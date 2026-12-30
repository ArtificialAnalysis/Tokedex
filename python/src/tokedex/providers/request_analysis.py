"""Transport-independent provider request shaping and fidelity analysis."""

from __future__ import annotations

import contextlib
import copy
from collections.abc import Callable, Collection, Mapping, Sequence
from typing import Any

from tokedex.catalogue import load_provider_facts, load_runtime
from tokedex.codecs.canonical import (
    GOOGLE,
    MESSAGES,
    RESPONSES,
    bound_chat_conventions,
    chat_conventions,
    chat_echo_issues,
    chat_file_issues,
    chat_inlined_text_file,
    chat_named_choice_issues,
    chat_tool_attachment_issues,
    chat_wire_host,
    check_chat_body,
    compaction_marker,
    encode_request,
    file_name_issues,
    google_reasoning_include_issues,
    holds_anthropic_reasoning,
    ignored_messages_controls,
    messages_cache_hint_mapped,
    project_flat_chat_body,
    raw_stream_notes,
    refuse,
    refuse_closed_schema_defaults,
    thinking_budget_omitted,
)
from tokedex.codecs.chat_scope import (
    chat_wire_model,
    effective_chat_request,
    raw_chat_document_in_image_path,
    raw_chat_input_paths,
)
from tokedex.codecs.conversation_details import analyzed_conversation, conversation_places
from tokedex.codecs.input_sources import inline_data_urls, input_requirements, source_parts
from tokedex.codecs.instruction_items import at_written_paths, with_instruction_items_in_input
from tokedex.codecs.request_fields import asks_for
from tokedex.codecs.request_issues import (
    MESSAGE_NAME_FEATURE,
    STRICT_TOOL_FEATURE,
    UNKNOWN_FIELD_FEATURE,
    cache_field_issues,
    chat_reasoning_include_issues,
    document_issues,
    image_detail_paths,
    implied_request_notes,
    in_report_order,
    item_status_issues,
    located_items,
    message_name_issues,
    original_image_detail_issues,
    requests_document_citations,
    signature_issues,
    strict_tool_issues,
    tool_result_issues,
    uncarried_request_issues,
    unknown_field_issues,
)
from tokedex.codecs.responses_cache import compiled_cache_controls, foreign_breakpoints
from tokedex.codecs.xai import prepare_xai_request
from tokedex.core._internal.json import is_array, is_object, object_value
from tokedex.core.capabilities import ProviderCapability
from tokedex.core.documents import with_fetched_document_placeholders
from tokedex.core.errors import (
    ConfigurationError,
    ConfigurationErrorData,
)
from tokedex.core.ir import (
    CanonicalResponseRequest,
    FidelityDegradation,
    FidelityError,
    FidelityIssue,
    FidelityPolicy,
    analyze_function_input_schemas,
    analyze_reasoning_effort,
    apply_provider_degradations,
    evaluate_provider_constraints,
    evaluate_provider_degradations,
    fidelity_decision,
    fidelity_report,
    merge_fidelity_reports,
    request_dict,
)

Json = dict[str, Any]
MessagesWire = Mapping[str, str | int]


INPUT_MODALITIES = ("image", "file", "audio", "video")


def declared_input_modalities(value: Any) -> set[str]:
    if value is None:
        return set()
    if (
        not is_array(value)
        or any(not isinstance(kind, str) or kind not in INPUT_MODALITIES for kind in value)
        or len(set(value)) != len(value)
    ):
        raise ConfigurationError(
            ConfigurationErrorData(
                subkind="InvalidConfig", message="input_modalities must list distinct input kinds"
            )
        )
    return {str(kind) for kind in value}


def refused_beta_issues(
    betas: Sequence[str], refused: Collection[str], provider: str
) -> list[FidelityIssue]:
    """Each ``anthropic-beta`` value the deployment's host answers with a 400, unsupported here.

    A Group then routes the request to a member that takes it, and a request pinned to
    this deployment is refused before it is sent.
    """
    return [
        FidelityIssue(
            path="$.headers.anthropic-beta",
            feature=f"anthropic-beta {beta} on {provider}",
            fidelity="unsupported",
        )
        for beta in dict.fromkeys(betas)
        if beta in refused
    ]


def _base_profile(facts: Json, dialect: str, provider: str) -> Json:
    if dialect == "bedrock.converse":
        # Transport only: the codec's own profile, as TypeScript's Converse client declares it.
        from tokedex.codecs.bedrock_converse import PROFILE

        return PROFILE
    if dialect == "cohere.chat":
        # Cohere's codec declares its own profile, as its TypeScript client does.
        from tokedex.codecs.cohere import PROFILE

        return PROFILE
    key = "xai.responses" if provider == "xai" and dialect == "openai.responses" else dialect
    return facts["protocolProfiles"][key]


def _profile_id(profile: Json, dialect: str, provider: str) -> str:
    if dialect == "openai.chat-completions":
        return "openai:chat_completions" if provider == "openai" else provider + ":openai-chat"
    if dialect == "openai.responses" and provider != "xai":
        return provider + ":responses"
    return profile["id"]


def protocol_profile_id(facts: Json, dialect: str, provider: str) -> str:
    # Admission and continuation need the identity only, even on a refusal.
    return _profile_id(_base_profile(facts, dialect, provider), dialect, provider)


def protocol_profile(facts: Json, dialect: str, provider: str) -> Json:
    profile = copy.deepcopy(_base_profile(facts, dialect, provider))
    profile["provider"] = provider
    profile["id"] = _profile_id(profile, dialect, provider)
    return profile


class RequestAnalysis:
    """Catalogue facts and caller declarations needed to prepare and analyze a request.

    This object performs no network I/O and owns no HTTP resources. Document fetching is
    represented only by whether placeholders are admissible during analysis.
    """

    def __init__(
        self,
        *,
        name: str,
        dialect: str,
        default_args: Mapping[str, Any] | None = None,
        input_modalities: list[str] | None = None,
        reviewed_host: str | None = None,
        max_output_tokens: int | None = None,
        messages_wire: MessagesWire | Callable[[str], MessagesWire] | None = None,
        declared_capabilities: tuple[ProviderCapability, ...] = (),
        fetch_documents: bool = False,
        prompt_cache_placement: str | None = None,
        unreviewed_input: bool = False,
        document_input: bool = False,
        capabilities_explicit: bool = False,
        runtime: Json | None = None,
        facts: Json | None = None,
        responses_cache_policy: Json | None = None,
        request_contract_id: str | None = None,
        carries_cache_key: bool = False,
        chat_host: Json | None = None,
        refused_betas: Sequence[str] = (),
    ) -> None:
        self.name = name
        self.dialect = dialect
        self._defaults = dict(default_args or Json())
        self._modalities = declared_input_modalities(input_modalities)
        self._declared_input = input_modalities is not None
        self._unreviewed_input = unreviewed_input and input_modalities is None
        self._document_input = document_input
        self._capabilities_explicit = capabilities_explicit
        self.reviewed_host = reviewed_host
        # A compatible client's name scopes caller options and diagnostics. Only its
        # validated reviewed host can select an installed deployment or own a file.
        self._protocol_provider = reviewed_host or (
            "openai-compatible" if unreviewed_input else name
        )
        self._max_output_tokens = max_output_tokens
        self._messages_wire = messages_wire
        self._declared_capabilities = declared_capabilities
        self._fetch_documents = fetch_documents
        self._prompt_cache_placement = prompt_cache_placement
        self._runtime = runtime if runtime is not None else load_runtime()
        self.facts = facts if facts is not None else load_provider_facts()
        # A host's own Chat wire follows its reviewed host, never a client merely named after it.
        # An installed deployment states its host's wire directly.
        self.chat_host = (
            chat_host
            if chat_host is not None
            else chat_wire_host(self.facts, reviewed_host)
            if self.dialect == "openai.chat-completions" and reviewed_host is not None
            else None
        )
        self._responses_cache_policy = copy.deepcopy(responses_cache_policy)
        self._request_contract_id = request_contract_id
        self._carries_cache_key = carries_cache_key
        # The `anthropic-beta` values the deployment's host answers with a 400.
        self._refused_betas = tuple(refused_betas)

    def _deployment(self, model: str) -> Json:
        known = next(
            (
                entry
                for entry in self._runtime["compiled"]["deployments"]
                if entry["providerId"] == self._protocol_provider
                and entry["upstreamModelId"] == model
                and any(
                    operation["providerDialectId"] == self.dialect
                    for operation in entry["operations"]
                )
            ),
            None,
        )
        if known is not None:
            deployment = copy.deepcopy(known)
            deployment["operation"] = next(
                operation
                for operation in deployment["operations"]
                if operation["providerDialectId"] == self.dialect
            )
            if self.dialect == GOOGLE:
                deployment["operation"]["requestContractId"] = (
                    self._request_contract_id or "google.generate-content.request.v1"
                )
            return deployment
        native = dict(self.facts["anthropic"]["messagesWire"]).get(model)
        ceiling = dict(self.facts["anthropic"]["ceilings"]).get(model)
        aliases = dict(self.facts["anthropic"]["aliases"])
        if ceiling is None and model in aliases:
            ceiling = dict(self.facts["anthropic"]["ceilings"]).get(aliases[model])
        return {
            "providerId": self._protocol_provider,
            "upstreamModelId": model,
            "limits": {**({"maxOutputTokens": ceiling} if ceiling is not None else Json())},
            "native": {"messagesWire": native or Json()},
            "_unreviewed": True,
            "operation": {
                "providerDialectId": self.dialect,
                **(
                    {"requestContractId": "google.generate-content.request.v1"}
                    if self.dialect == GOOGLE
                    else {}
                ),
            },
        }

    def messages_wire(self, model: str) -> MessagesWire:
        if callable(self._messages_wire):
            return self._messages_wire(model)
        if self._messages_wire is not None:
            return self._messages_wire
        return self._deployment(model).get("native", {}).get("messagesWire") or {}

    def prepare(
        self,
        request: Json,
        *,
        stream: bool = False,
        prompt_cache_placement: str | None = None,
        flat_chat: bool = False,
        count_tokens: bool = False,
        fidelity: FidelityPolicy = "strict",
    ) -> tuple[Json, Json]:
        request = inline_data_urls(request)
        original = request
        if flat_chat:
            request = effective_chat_request(request, self.dialect, self.name)
        deployment = self._deployment(
            chat_wire_model(original, self.dialect, self.name) if flat_chat else request["model"]
        )
        deployment["_countTokens"] = count_tokens
        if self._max_output_tokens is not None:
            deployment["limits"]["maxOutputTokens"] = self._max_output_tokens
        if self._messages_wire is not None:
            deployment.setdefault("native", {})["messagesWire"] = dict(
                self.messages_wire(request["model"])
            )
        self._admit_input_modalities(request, deployment)
        if flat_chat:
            self._admit_raw_input(original, deployment)
        refuse_closed_schema_defaults(self._defaults, self.chat_host, self.name)
        body = encode_request(
            request,
            deployment,
            self.facts,
            stream=stream,
            fidelity=fidelity,
            responses_cache_policy=self._responses_cache_policy,
            passthrough_wins=flat_chat,
            option_namespace=self.name,
            prompt_cache_placement=(
                "caller"
                if flat_chat or self._prompt_cache_placement == "caller"
                else prompt_cache_placement
            ),
            chat_host=self.chat_host,
        )
        # Keep the encoder's field order, especially Chat's leading model.
        for key, value in copy.deepcopy(self._defaults).items():
            body.setdefault(key, value)
        if flat_chat:
            body = project_flat_chat_body(body, self.dialect)
        # Defaults and the Chat projection join after encoding, so the final body is held too.
        check_chat_body(body, self.chat_host)
        return body, deployment

    def _admitted_input(self, deployment: Json) -> set[str] | None:
        """The kinds of input this model may be sent, or None where the host alone decides."""
        if deployment.get("_unreviewed"):
            return None if self._unreviewed_input else self._modalities
        behaviors = {
            entry["behaviorContractId"]: entry["capabilityId"]
            for entry in self._runtime["compiled"]["behaviorContractDefinitions"]
        }
        return {
            behaviors[binding["behaviorContractId"]].removeprefix("input.")
            for binding in deployment["operation"].get("effectiveBehaviorBindings", [])
        }

    def _input_issue(self, deployment: Json, kind: str, path: str) -> FidelityIssue:
        name = "document" if kind == "file" else kind
        feature, model = name + " input", deployment["upstreamModelId"]
        if not deployment.get("_unreviewed"):
            api = deployment.get("providerApiId", self.name)
            reason = f"the catalogue does not admit {feature} for {model} on {api}"
        elif self._declared_input:
            reason = (
                f"{model} has no reviewed input authority, and this client's input_modalities "
                f"do not declare {feature}"
            )
        else:
            reason = (
                f"{model} has no reviewed input authority; declare input_modalities on the client "
                f"to send it {feature}"
            )
        return FidelityIssue(
            code=f"provider.{name}_input.unsupported",
            path=path,
            feature=feature,
            fidelity="unsupported",
            reason=reason,
        )

    def input_issues(self, request: Json, deployment: Json | None = None) -> list[FidelityIssue]:
        """Each kind of input this model can't be sent, at the first place the request holds it."""
        deployment = deployment or self._deployment(request["model"])
        admitted = self._admitted_input(deployment)
        found: dict[str, str] = {}
        # The caller is told of the conversation before the instructions.
        parts = sorted(source_parts(request), key=lambda at: not at[1].startswith("$.input"))
        for part, path in parts:
            if self.dialect == "openai.chat-completions" and chat_inlined_text_file(part):
                continue
            for kind in input_requirements(part):
                # A screenshot is what a computer result is, so the result is named.
                found.setdefault(kind, path if "type" in part else path.removesuffix(".output"))
        return [
            self._input_issue(deployment, kind, found[kind])
            for kind in INPUT_MODALITIES
            if admitted is not None and kind in found and kind not in admitted
        ]

    def _admit_input_modalities(self, request: Json, deployment: Json) -> None:
        if issues := self.input_issues(request, deployment):
            raise FidelityError(issues, "request")

    def _admit_raw_input(self, request: Json, deployment: Json) -> None:
        admitted = self._admitted_input(deployment)
        raw = raw_chat_input_paths(request, self.dialect, self.name)
        issues = [
            self._input_issue(deployment, kind, path)
            for kind, path in raw.items()
            if admitted is not None and kind not in admitted
        ]
        if issues:
            raise FidelityError(issues, "request")
        if self.name == "openai":
            path = raw_chat_document_in_image_path(request, self.dialect, self.name)
            if path is not None:
                refuse(
                    path,
                    "document in image_url (send it in a file part)",
                    "provider.document_input.in_image_url",
                )

    def flat_input(self, request: Json) -> Json:
        effective = effective_chat_request(request, self.dialect, self.name)
        deployment = self._deployment(chat_wire_model(request, self.dialect, self.name))
        self._admit_input_modalities(effective, deployment)
        self._admit_raw_input(request, deployment)
        return effective

    def profile(self) -> Json:
        profile = protocol_profile(self.facts, self.dialect, self.name)
        if self.dialect == "openai.chat-completions" and self.name != "openai":
            profile["capabilities"]["reasoning_replay"] = (
                "native" if "reasoning" in self._declared_capabilities else "unsupported"
            )
        if self._capabilities_explicit:
            for feature, capability in {
                "reasoning": "reasoning",
                "function_tools": "toolCalling",
                "multimodal": "vision",
                "structured_output": "structuredOutput",
            }.items():
                if capability not in self._declared_capabilities:
                    profile["capabilities"][feature] = "unsupported"
        return profile

    def refuse_unbounded_max_tokens(self, value: Json) -> None:
        # Runs before a native max_tokens, the caller's or a default, is lifted or sent.
        if self.dialect != "openai.chat-completions":
            return
        from tokedex.codecs.chat_scope import (
            refuse_host_refused_options,
            refuse_unbounded_max_tokens,
        )

        host: Json = next(
            (
                row
                for row in self.facts["openAiCompatibleHosts"]
                if row["providerId"] == self._protocol_provider
            ),
            Json(),
        )
        defaults = {"providerOptions": {"other": {self.name: self._defaults}}}
        refuse_unbounded_max_tokens(value, self.name, host)
        refuse_unbounded_max_tokens(defaults, self.name, host)
        refuse_host_refused_options(value, self.name, host)
        refuse_host_refused_options(defaults, self.name, host)

    def with_defaults(self, request: CanonicalResponseRequest) -> CanonicalResponseRequest:
        from tokedex.codecs.chat_scope import normalize_native_generation

        value = inline_data_urls(request_dict(request))
        self.refuse_unbounded_max_tokens(value)
        explicit = copy.deepcopy(value)
        defaults = copy.deepcopy(self._defaults)
        if not defaults:
            return request
        if self.dialect == "openai.chat-completions":
            options: Json = value.get("providerOptions") or Json()
            other: Json = options.get("other") or Json()
            # The caller's own fields keep the name the caller gave them, so a refusal can say it.
            namespace = (
                "openai" if other.get(self.name) is None and other.get("openai") else self.name
            )
            value["providerOptions"] = {
                **options,
                "other": {
                    **{key: child for key, child in other.items() if key != "openai"},
                    namespace: {**defaults, **(other.get(namespace) or Json())},
                },
            }
        else:
            namespace = "google.gemini" if self.dialect == GOOGLE else self.dialect
            extensions: Json = value.get("extensions") or Json()
            if self.dialect == GOOGLE:
                options = value.get("providerOptions") or Json()
                overridden = {
                    **(options.get("google") or Json()),
                    **(options.get("other", {}).get("google") or Json()),
                }
                defaults = {key: child for key, child in defaults.items() if key not in overridden}
            value["extensions"] = {
                **extensions,
                namespace: {
                    **defaults,
                    **extensions.get(namespace, {}),
                },
            }
        normalize_native_generation(value, self.dialect, self.name)
        # Defaults fill missing canonical controls; the caller's explicit values
        # have already absorbed per-call native overrides at the Chat boundary.
        for key, child in explicit.items():
            if key in {"providerOptions", "extensions"}:
                continue
            if key in {"reasoning", "streamOptions", "logprobs"} and is_object(child):
                value[key] = {**(value.get(key) or Json()), **child}
            else:
                value[key] = child
        result = CanonicalResponseRequest.model_validate(value)
        capability = getattr(request, "_native_preservation", None)
        if capability is not None:
            setattr(result, "_native_preservation", capability)
        return result

    def analyze_request(
        self,
        request: CanonicalResponseRequest,
        policy: FidelityPolicy = "strict",
        *,
        flat_chat: bool = False,
        native_messages: bool = False,
        count_tokens: bool = False,
        native_betas: Sequence[str] = (),
        custom_names: Collection[str] = (),
    ) -> Json:
        """Report how the request maps to this provider; ``native_betas`` are the beta
        tokens a native Messages request carries in its ``anthropic-beta`` header, and
        ``custom_names`` the custom tools the request already declares as functions."""
        profile = self.profile()
        effective = self.with_defaults(request)

        def chat_host() -> Json:
            return chat_conventions(self._deployment(request.model), self.facts, self.chat_host)

        asked, left_out = analyzed_conversation(
            request_dict(effective),
            profile,
            policy,
            conversation_places(
                self.dialect,
                self.name,
                closed_chat_schema=self.dialect == "openai.chat-completions"
                and chat_host().get("requestFields") is not None,
            ),
        )
        # What is found below is reported at the paths the caller wrote.
        original = with_instruction_items_in_input(asked) if self.dialect == RESPONSES else asked
        prepared = (
            effective_chat_request(original, self.dialect, self.name) if flat_chat else original
        )
        unmarked = False
        if self._responses_cache_policy is not None:
            # The encoder names what it refuses.
            with contextlib.suppress(FidelityError):
                prepared, unmarked = compiled_cache_controls(
                    prepared, self._responses_cache_policy, policy
                )
        features = _request_features(prepared, self.dialect, profile)
        if unmarked:
            features.add("prompt_cache.breakpoint")
        elif self._responses_cache_policy is not None and not foreign_breakpoints(
            prepared, parts=False
        ):
            features.discard("prompt_cache.breakpoint")
        if self.dialect == MESSAGES:
            takes = self.messages_wire(prepared["model"])
            if takes.get("adaptiveThinking") == "absent" and (
                takes.get("thinkingBudget") != "ignored"
            ):
                # A Claude model that takes only a manual budget summarizes its thinking anyway.
                features.discard("reasoning.summary.auto")
        google_include = google_reasoning_include_issues(prepared, self._request_contract_id)
        if google_include:
            features.discard("responses.reasoning_encrypted_content")
        xai = self.name == "xai" and self.dialect == RESPONSES
        if self.dialect == GOOGLE and policy != "strict":
            history = prepared.get("input")
            if is_array(history) and any(map(holds_anthropic_reasoning, history)):
                features.add("responses.foreign_reasoning_replay")
        # xAI's preparation can drop items, so these keep the caller's paths.
        notes = [
            *file_name_issues(prepared, self.dialect),
            *document_issues(prepared, self.dialect),
            *implied_request_notes(prepared, self.dialect),
            *chat_echo_issues(prepared, self._deployment(prepared["model"])),
            *cache_field_issues(prepared, self.dialect),
            *raw_stream_notes(prepared, self.dialect, self.name, policy),
            # xAI's preparation answers for a signed call itself.
            *signature_issues(
                prepared, self.dialect, items_sent=policy == "best_effort" and not xai
            ),
        ]
        if (
            native_messages
            and self.dialect == MESSAGES
            and request.stream is True
            and object_value(object_value(prepared.get("providerOptions")).get("anthropic")).get(
                "mcpServers"
            )
        ):
            # A Messages caller's own stream has no place yet for what a connector returned.
            notes.append(
                FidelityIssue(
                    path="$.providerOptions.anthropic.mcpServers",
                    feature="streamed Anthropic MCP connectors",
                    reason="The stream a Messages client is sent does not carry MCP tool-use and "
                    "result blocks.",
                )
            )
        if not xai:
            notes.extend(item_status_issues(located_items(prepared), self.dialect, self.name))
        uncarried = uncarried_request_issues(prepared, self.dialect, self.name, custom_names)
        names = message_name_issues(prepared, self.dialect, chat_host)
        strict_tools = strict_tool_issues(prepared, self.dialect, flat_chat=flat_chat)
        unknown = unknown_field_issues(prepared, self.dialect)
        if names:
            features.add(MESSAGE_NAME_FEATURE)
        if unknown:
            features.add(UNKNOWN_FIELD_FEATURE)
        if strict_tools and not flat_chat:
            features.add(STRICT_TOOL_FEATURE)
        original_detail = original_image_detail_issues(prepared, self.dialect, self.name, chat_host)
        # A host that takes instructions only ahead of the conversation is sent a later one there.
        if _late_instruction(prepared) and self._hoists_instructions(
            request.model, native_messages=native_messages
        ):
            features.add("responses.non_leading_instruction")
        xai_issues: list[FidelityIssue] = []
        if xai:
            prepared, xai_features, xai_issues = prepare_xai_request(prepared, profile, policy)
            features.update(xai_features)
        body: Json = {}
        reports = [
            fidelity_report(google_include, policy),
            fidelity_report(xai_issues, policy),
            fidelity_report(chat_reasoning_include_issues(prepared, self.dialect), policy),
            fidelity_report(uncarried, policy),
            fidelity_report(notes, policy),
            fidelity_report(names, policy),
            fidelity_report(unknown, policy),
            fidelity_report(strict_tools, policy),
            fidelity_report(original_detail, policy),
            fidelity_report(chat_file_issues(prepared, self.dialect), policy),
            fidelity_report(chat_tool_attachment_issues(prepared, self.dialect), policy),
            fidelity_report(tool_result_issues(prepared, self.dialect), policy),
            fidelity_report(
                chat_named_choice_issues(prepared, self.dialect, self.chat_host or Json()), policy
            ),
            analyze_reasoning_effort(effective, profile),
            analyze_function_input_schemas(profile, _function_schema_targets(prepared)),
        ]
        if (
            not count_tokens
            and self.dialect == MESSAGES
            and prepared.get("maxOutputTokens") is None
        ):
            reports.append(
                fidelity_report(
                    [
                        FidelityIssue(
                            code="provider.max_output_tokens.provider_default",
                            path="$.maxOutputTokens",
                            feature="maximum output tokens",
                            fidelity="native",
                            reason=(
                                "the request states no maximum and the Anthropic wire requires "
                                "one, so the selected model's reviewed ceiling is sent"
                            ),
                            provider_profile_id=profile["id"],
                        )
                    ],
                    policy,
                )
            )
        reasoning: Json = prepared.get("reasoning") or Json()
        stream_options: Json = prepared.get("streamOptions") or Json()
        reports.append(fidelity_report(self._provider_control_issues(prepared, profile)))
        if self._refused_betas:
            options: Json = original.get("providerOptions") or Json()
            anthropic_options: Json = options.get("anthropic") or Json()
            option_betas = anthropic_options.get("betas")
            requested = [
                *native_betas,
                *(option_betas if is_array(option_betas) else []),
            ]
            reports.append(
                fidelity_report(
                    refused_beta_issues(requested, self._refused_betas, self.name), policy
                )
            )
        try:
            if self._fetch_documents and self.dialect == "openai.chat-completions":
                prepared = with_fetched_document_placeholders(prepared)
                if flat_chat:
                    original = with_fetched_document_placeholders(original)
            body, deployment = self.prepare(
                original if flat_chat else prepared,
                stream=request.stream is True,
                count_tokens=count_tokens,
                fidelity=policy,
                flat_chat=flat_chat,
            )
            wire: Json = deployment.get("native", {}).get("messagesWire") or Json()
            if (
                self.dialect == MESSAGES
                and (body.get("thinking") or Json()).get("type") == "enabled"
            ):
                features.add("reasoning.manual")
            if (
                self.dialect == MESSAGES
                and reasoning.get("mode") == "adaptive"
                and reasoning.get("budgetTokens") is None
                and not isinstance(
                    (reasoning.get("extensions") or Json()).get(MESSAGES, {}).get("budget_tokens"),
                    (int, float),
                )
                and reasoning.get("effort") != "none"
                and not isinstance(reasoning.get("effort"), (int, float))
                and wire.get("adaptiveThinking") == "absent"
            ):
                features.add("reasoning.adaptive_manual_budget")
            if self.dialect == MESSAGES and thinking_budget_omitted(prepared, wire):
                features.add("reasoning.thinking_budget_omitted")
            if self.dialect == MESSAGES:
                ignored = ignored_messages_controls(prepared, wire)
                features.update(signal for signal, _ in ignored)
                reports.append(fidelity_report([issue for _, issue in ignored], policy))
        except FidelityError as error:
            known = [*uncarried, *xai_issues]
            refused = [issue for issue in error.issues if issue not in known]
            if self.dialect == GOOGLE and any(
                issue.path.startswith("$.input[") for issue in refused
            ):
                # The codec names the first item it can't replay, not a second root-level loss.
                features.discard("responses.unsigned_replayed_call")
            reports.append(fidelity_report(refused, policy))
        if self.dialect == "openai.chat-completions":
            stream_issues: list[FidelityIssue] = []
            if stream_options.get("includeObfuscation") is not None:
                stream_issues.append(
                    FidelityIssue(
                        path="$.streamOptions.includeObfuscation", feature="stream obfuscation"
                    )
                )
            if (
                stream_options.get("includeUsage") is False
                and (self.chat_host or Json()).get("omitStreamOptions") is True
            ):
                # A host sent no stream_options cannot be told to leave usage out.
                stream_issues.append(
                    FidelityIssue(
                        path="$.streamOptions.includeUsage",
                        feature="usage left out of the stream",
                        reason="usage on the stream without stream_options is unverified",
                    )
                )
            if stream_options.get("includeUsage") is False and prepared.get("stream") is not True:
                stream_issues.append(
                    FidelityIssue(
                        path="$.streamOptions.includeUsage",
                        feature="usage stream option on non-stream request",
                    )
                )
            reports.append(fidelity_report(stream_issues, policy))
        cache: Json = prepared.get("promptCache") or Json()
        if cache:
            if self._carries_cache_key:
                carried = isinstance(cache.get("key"), str) and all(
                    key == "key" or value is None for key, value in cache.items()
                )
            elif self.dialect == GOOGLE:
                carried = False
            else:
                carried = (
                    self.dialect == MESSAGES
                    and not flat_chat
                    and messages_cache_hint_mapped(cache, body)
                ) or all(
                    value is None
                    or (key == "key" and body.get("prompt_cache_key") == value)
                    or (key == "retention" and body.get("prompt_cache_retention") == value)
                    or (
                        key in {"mode", "ttl"}
                        and body.get("prompt_cache_options", {}).get(key) == value
                    )
                    # The encoder sends its raw fields, or has refused them.
                    or (key == "extensions" and self.dialect == "openai.responses" and not xai)
                    for key, value in cache.items()
                )
            if not carried:
                if xai:
                    features.add("xai.prompt_cache_options")
                elif self.dialect != "openai.responses" and not (
                    self.dialect == "openai.chat-completions" and self.name == "openai"
                ):
                    features.add("prompt_cache.transport_hint")
                else:
                    reports.append(
                        fidelity_report(
                            [FidelityIssue(path="$.promptCache", feature="promptCache")]
                        )
                    )
        # The reviewed profile supplies both the diagnosis and the sole approved
        # best-effort transformation. Strict admission retains every loss.
        losses = evaluate_provider_degradations(profile, features, "best_effort")
        diagnosed = {
            (issue.code, issue.path)
            for entry in reports
            for issue in entry["issues"]
            if issue.fidelity == "unsupported"
        }
        reports.extend(
            [
                evaluate_provider_constraints(profile, features),
                fidelity_report(
                    [
                        FidelityIssue.model_validate(
                            {
                                "code": loss.code,
                                "path": loss.path,
                                "feature": loss.feature,
                                "reason": loss.reason,
                                "providerProfileId": profile["id"],
                                **(
                                    {"relatedPaths": loss.related_paths}
                                    if loss.related_paths is not None
                                    else {}
                                ),
                            }
                        )
                        for loss in losses
                        if not any(
                            (loss.code, path) in diagnosed
                            for path in [loss.path, *(loss.related_paths or [])]
                        )
                    ]
                ),
            ]
        )
        diagnosis = in_report_order(merge_fidelity_reports(*reports)["issues"], self.dialect)
        report = apply_provider_degradations(profile, features, diagnosis, policy)
        # xAI's own losses come before those it shares with OpenAI.
        own = {issue.code for issue in xai_issues}

        def shared(loss: FidelityDegradation) -> bool:
            return loss.code not in own

        report["degradations"].sort(key=shared)
        issues: list[FidelityIssue] = at_written_paths(report["issues"], asked, original)
        report["degradations"] = at_written_paths(report["degradations"], asked, original)
        report = merge_fidelity_reports(
            fidelity_report([], policy, left_out), {**report, "issues": issues}
        )
        return {
            "issues": [issue.model_dump(by_alias=True, exclude_unset=True) for issue in issues],
            "decision": fidelity_decision(profile, report, policy).model_dump(
                by_alias=True, exclude_unset=True
            )
            if report["fidelity"] != "unsupported"
            else None,
        }

    def _hoists_instructions(self, model: str, *, native_messages: bool) -> bool:
        if self.dialect == GOOGLE:
            return True
        if self.dialect == MESSAGES:
            accepted = self.messages_wire(model).get("midConversationSystem") == "accepted"
            return not (native_messages and accepted)
        if self.dialect != "openai.chat-completions":
            return False
        # A Chat model whose template takes system messages only at the start.
        host = {**(self.chat_host or Json()), **bound_chat_conventions(self._deployment(model))}
        return host.get("systemMessages") == "leading-only"

    def _provider_control_issues(self, request: Json, profile: Json) -> list[FidelityIssue]:
        """Collect unsupported controls in their canonical diagnosis order.

        Policy-specific losses and codec diagnostics stay in ``analyze_request``;
        these controls remain unsupported even under best-effort admission.
        """
        reasoning: Json = request.get("reasoning") or Json()
        control_issues: list[FidelityIssue] = []
        provider_options: Json = request.get("providerOptions") or Json()
        openai_options: Json = provider_options.get("openai") or Json()
        compiled_openai_chat = (
            self.dialect == "openai.chat-completions"
            and self.name == "openai"
            and self._request_contract_id is not None
        )
        if "openai" in provider_options and compiled_openai_chat:
            control_issues.append(
                FidelityIssue(
                    path="$.providerOptions.openai",
                    feature="provider options for another dialect",
                )
            )
        if self.dialect == "openai.chat-completions":
            host: Json = next(
                (
                    row
                    for row in self.facts["openAiCompatibleHosts"]
                    if row["providerId"] == self._protocol_provider
                ),
                Json(),
            )
            # A host without OpenAI's request options refuses the options as a whole.
            if self.name != "openai" and not host.get("openAiRequestOptions"):
                if "openai" in provider_options:
                    control_issues.append(
                        FidelityIssue(
                            path="$.providerOptions.openai",
                            feature="OpenAI-specific options on Chat-compatible target",
                        )
                    )
            elif openai_options.get("moderation") is not None:
                control_issues.append(
                    FidelityIssue(
                        path="$.providerOptions.openai.moderation",
                        feature="OpenAI moderation on Chat Completions",
                    )
                )
            if compiled_openai_chat and request.get("promptCache") is not None:
                control_issues.append(FidelityIssue(path="$.promptCache", feature="promptCache"))
        input_items = request.get("input")
        input_items = input_items if is_array(input_items) else list[Json]()
        capabilities: Json = profile["capabilities"]
        if capabilities.get("reasoning") == "unsupported" and (
            reasoning or any(item.get("type") == "reasoning" for item in input_items)
        ):
            control_issues.append(FidelityIssue(path="$.reasoning", feature="reasoning"))
        if capabilities.get("function_tools") == "unsupported" and (
            request.get("tools")
            or any(
                item.get("type") in {"function_call", "function_call_output"}
                for item in input_items
            )
        ):
            control_issues.append(FidelityIssue(path="$.tools", feature="function tools"))
        if capabilities.get("structured_output") == "unsupported" and (
            _text_format(request) not in {None, "text"}
        ):
            control_issues.append(FidelityIssue(path="$.text.format", feature="structured output"))
        if capabilities.get("multimodal") == "unsupported":
            for item in input_items:
                parts = item.get("content", item.get("output"))
                for part in parts if is_array(parts) else list[Json]():
                    if part.get("type") in {
                        "input_text",
                        "output_text",
                        "reasoning_text",
                        "refusal",
                    }:
                        continue
                    mime = (part.get("source") or Json()).get("mediaType", "")
                    if (
                        self._document_input
                        and part.get("type") == "input_file"
                        and not mime.startswith("image/")
                    ):
                        continue
                    control_issues.append(
                        FidelityIssue(path="$.input", feature="multimodal content")
                    )
                    break
        if self.dialect == "openai.chat-completions":
            for field, feature in (
                ("budgetTokens", "manual thinking token budget"),
                ("summary", "reasoning summary"),
                ("context", "reasoning context"),
                ("includeThoughts", "Google thought-summary inclusion"),
            ):
                if reasoning.get(field) is not None:
                    control_issues.append(
                        FidelityIssue(path="$.reasoning." + field, feature=feature)
                    )
            if reasoning.get("mode") is not None and (
                reasoning["mode"] != "adaptive" or reasoning.get("budgetTokens") is not None
            ):
                control_issues.append(
                    FidelityIssue(path="$.reasoning.mode", feature="manual thinking mode")
                )
        if self.dialect in {MESSAGES, GOOGLE}:
            if reasoning.get("summary") not in (None, "auto"):
                control_issues.append(
                    FidelityIssue(path="$.reasoning.summary", feature="reasoning summary")
                )
            if reasoning.get("context") is not None:
                control_issues.append(
                    FidelityIssue(path="$.reasoning.context", feature="reasoning context")
                )
        if self.dialect == MESSAGES and reasoning.get("includeThoughts") is not None:
            control_issues.append(
                FidelityIssue(
                    path="$.reasoning.includeThoughts", feature="Google thought-summary inclusion"
                )
            )
        mode = reasoning.get("mode")
        if self.dialect == MESSAGES and mode not in (None, "manual", "adaptive"):
            control_issues.append(FidelityIssue(path="$.reasoning.mode", feature=mode))
        elif (
            self.dialect == GOOGLE
            and mode is not None
            and (mode != "adaptive" or reasoning.get("budgetTokens") is not None)
        ):
            control_issues.append(
                FidelityIssue(
                    path="$.reasoning.mode",
                    feature="Anthropic reasoning mode",
                    code="provider.fidelity.google.reasoning_mode",
                    reason="Gemini has no exact carrier for Anthropic manual/adaptive mode.",
                )
            )
        stream_options: Json = request.get("streamOptions") or Json()
        if (
            self.dialect in {GOOGLE, MESSAGES}
            and stream_options.get("includeObfuscation") is not None
        ):
            control_issues.append(
                FidelityIssue(
                    path="$.streamOptions.includeObfuscation", feature="stream obfuscation"
                )
            )
        return control_issues


def _late_instruction(request: Json) -> bool:
    """Whether a system or developer message follows the start of the conversation."""
    started = False
    for item, _ in located_items(request):
        if item["type"] == "message" and item["role"] in {"system", "developer"}:
            if started:
                return True
        elif not compaction_marker(item):
            started = True
    return False


def _function_schema_targets(request: Json) -> list[Json]:
    targets: list[Json] = []

    def visit(tools: Any, path: str) -> None:
        if not is_array(tools):
            return
        for index, tool in enumerate(tools):
            if tool["type"] == "function":
                targets.append({"tool": tool, "path": f"{path}[{index}].parameters"})
            elif tool["type"] in {"namespace", "tool_search", "deferred"}:
                visit(tool.get("config", {}).get("tools"), f"{path}[{index}].config.tools")

    visit(request.get("tools"), "$.tools")
    value = request.get("input")
    for index, item in enumerate(value if is_array(value) else []):
        if item["type"] in {"additional_tools", "tool_search_output"}:
            visit(item["tools"], f"$.input[{index}].tools")
    return targets


def _request_features(request: Json, dialect: str, profile: Json) -> set[str]:
    features: set[str] = set()
    if dialect == GOOGLE:
        from tokedex.codecs.canonical import google_unsigned_replayed_calls

        if google_unsigned_replayed_calls(request):
            features.add("responses.unsigned_replayed_call")
        tools: list[Json] = request.get("tools") or []
        if request.get("parallelToolCalls") is False and any(
            tool["type"] == "function" for tool in tools
        ):
            features.add("tool_calls.parallel_disabled")
    reasoning: Json = request.get("reasoning") or Json()
    if reasoning.get("budgetTokens") is not None:
        features.add("reasoning.manual")
    elif reasoning.get("mode") == "adaptive":
        features.add("reasoning.adaptive")
    if (
        dialect != MESSAGES
        and reasoning.get("mode") == "adaptive"
        and reasoning.get("budgetTokens") is None
    ):
        features.add("reasoning.cross_dialect_adaptive")
    if dialect not in {MESSAGES} and "display" in reasoning:
        features.add(
            "reasoning.display_omitted"
            if reasoning["display"] == "omitted"
            else "reasoning.display"
        )
    if dialect in {MESSAGES, GOOGLE} and image_detail_paths(request):
        features.add("image.detail")
    if dialect in {MESSAGES, GOOGLE} and reasoning.get("summary") == "auto":
        features.add("reasoning.summary.auto")
    if dialect == GOOGLE and request.get("include") == ["reasoning.encrypted_content"]:
        features.add("responses.reasoning_encrypted_content")
    if dialect in {"openai.chat-completions", GOOGLE}:
        if request.get("metadata") is not None:
            features.add("request.metadata")
        if asks_for(request, "contextManagement"):
            features.add("request.context_management")
    if dialect == "openai.responses":
        from tokedex.codecs.canonical import carries_refused_metadata

        if carries_refused_metadata(request, profile["provider"]):
            features.add("request.metadata")
        context = request.get("contextManagement")
        if context is not None and any(edit.get("type") != "compaction" for edit in context):
            features.add("request.context_management")
    # xAI leaves the marker out with the rest of the state it can't read.
    if (
        dialect in {RESPONSES, MESSAGES, GOOGLE}
        and profile["provider"] != "xai"
        and any(compaction_marker(item) for item, _ in located_items(request))
    ):
        features.add("responses.context_compaction_marker")
    options: Json = request.get("providerOptions") or Json()
    anthropic_options: Json = options.get("anthropic") or Json()
    if dialect != MESSAGES and anthropic_options.get("betas"):
        features.add("request.anthropic_beta")
    if dialect != MESSAGES and requests_document_citations(request):
        features.add("document.citations")

    if dialect != MESSAGES and foreign_breakpoints(request):
        features.add("prompt_cache.breakpoint")
    choice = request.get("toolChoice")
    if isinstance(choice, str):
        features.add("tool_choice." + choice)
    elif is_object(choice) and choice.get("type") == "function":
        features.add("tool_choice.named")
    elif request.get("tools"):
        features.add("tool_choice.auto")
    if _text_format(request) == "json_schema":
        features.add(
            "structured_output.synthetic_forced_tool"
            if dialect == MESSAGES
            and profile["capabilities"].get("structured_output") == "lossless_transform"
            else "structured_output.native"
        )
    return features


def _text_format(request: Json) -> Any:
    return object_value(object_value(request.get("text")).get("format")).get("type")
