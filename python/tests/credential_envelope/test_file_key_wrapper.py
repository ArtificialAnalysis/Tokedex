"""The local-file KEK — custody, restart survival, and the transplant battery.

RESTART SURVIVAL IS THE PROPERTY. Everything else in this file supports it: seal
a credential, DROP the wrapper entirely, rebuild it from the same ``0600`` file
on disk, and open the envelope. That is the difference between this tier and
``InMemoryKeyWrapper``, and it is the reason a self-hoster no longer has to bring
a KMS to use BYOK.

The transplant battery is re-run here rather than assumed from the in-memory
tests: the security properties rest on "encryption context is BINDING" and
"rotation RETAINS old generations", and a wrapper is exactly the component that
could quietly stop honouring either.
"""

from __future__ import annotations

import json
import os
import stat
import threading
from dataclasses import replace
from pathlib import Path

import pytest
from tests.hang_limit import HANG_LIMIT_SECONDS

from tokedex.credential_envelope import (
    KEK_FILE_FORMAT,
    KEK_FILE_NAME,
    DataKeyNotAuthenticError,
    EnvelopeAad,
    EnvelopeDecryptionError,
    FileKekUnavailableError,
    FileKeyWrapper,
    InMemoryKeyWrapper,
    deserialize_envelope,
    encryption_context_from_aad,
    open_envelope,
    rewrap_envelope,
    seal_envelope,
    serialize_envelope,
    with_kek_identity,
)
from tokedex.credential_envelope import durable_publish as durable_publish_module

ACME = EnvelopeAad(
    tenant_id="acme",
    credential_binding_id="b-123",
    provider_slot="openai/api-key",
    credential_version=7,
    schema_version=1,
)
GLOBEX = EnvelopeAad(
    tenant_id="globex",
    credential_binding_id="b-987",
    provider_slot="anthropic/api-key",
    credential_version=2,
    schema_version=1,
)
SECRET = b"sk-live-filekek-0123456789-provider-key"


@pytest.fixture
def kek_dir(tmp_path: Path) -> Path:
    return tmp_path / "custody"


# ── THE property ─────────────────────────────────────────────────────────────


def test_an_envelope_survives_dropping_the_wrapper_and_rebuilding_it_from_the_file(
    kek_dir: Path,
) -> None:
    """Seal → drop the wrapper → reconstruct from the same 0600 KEK file → open."""
    first = FileKeyWrapper(kek_dir)
    stored = serialize_envelope(seal_envelope(SECRET, ACME, first))
    kek_id = first.kek_id

    del first  # the process "restarts"; nothing of the old wrapper survives

    second = FileKeyWrapper(kek_dir)
    assert second.kek_id == kek_id, "identity is read back from the file, not re-minted"
    assert open_envelope(deserialize_envelope(stored), ACME, second) == SECRET

    # PRESENCE is asserted above. The paired ABSENCE, over the same subject: the
    # raw key is in neither the stored envelope nor the KEK file on disk.
    sentinel = SECRET.decode()
    assert sentinel not in json.dumps(stored)
    assert sentinel not in (kek_dir / KEK_FILE_NAME).read_text()


def test_a_DIFFERENT_custody_directory_cannot_open_it(kek_dir: Path, tmp_path: Path) -> None:
    """Or the restart test above would pass against a wrapper that ignores its key."""
    stored = serialize_envelope(seal_envelope(SECRET, ACME, FileKeyWrapper(kek_dir)))
    stranger = FileKeyWrapper(tmp_path / "somebody-elses-custody")
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(deserialize_envelope(stored), ACME, stranger)


def test_an_in_memory_wrapper_cannot_open_a_file_kek_envelope(kek_dir: Path) -> None:
    """The two tiers share a SCHEME, deliberately — they must not share a KEY."""
    stored = serialize_envelope(seal_envelope(SECRET, ACME, FileKeyWrapper(kek_dir)))
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(deserialize_envelope(stored), ACME, InMemoryKeyWrapper())


# ── custody ──────────────────────────────────────────────────────────────────


def test_creates_a_0600_file_in_a_0700_directory(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    assert wrapper.path == kek_dir / KEK_FILE_NAME
    assert stat.S_IMODE(kek_dir.stat().st_mode) == 0o700
    assert stat.S_IMODE(wrapper.path.stat().st_mode) == 0o600


def test_the_file_is_the_documented_shape_and_never_holds_a_dek(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    contents = json.loads(wrapper.path.read_text())
    assert contents["format"] == KEK_FILE_FORMAT
    assert contents["kekId"] == wrapper.kek_id
    assert contents["currentVersion"] == 1
    assert set(contents["generations"]) == {"1"}
    assert len(contents["generations"]["1"]) == 64, "32 bytes of hex"
    assert set(contents) == {"format", "kekId", "currentVersion", "generations"}


def test_load_or_create_is_idempotent(kek_dir: Path) -> None:
    first = FileKeyWrapper(kek_dir)
    before = first.path.read_text()
    second = FileKeyWrapper(kek_dir)
    assert second.kek_id == first.kek_id
    assert second.path.read_text() == before, "a second boot must not re-mint the KEK"


def test_an_explicit_kek_id_is_stamped_once_and_then_read_back(kek_dir: Path) -> None:
    first = FileKeyWrapper(kek_dir, kek_id="urn:tokedex:file-kek:pinned")
    assert first.kek_id == "urn:tokedex:file-kek:pinned"
    # A later boot passing a DIFFERENT id must not silently re-identify the key:
    # the id is written into every envelope, so it has to keep meaning one key.
    second = FileKeyWrapper(kek_dir, kek_id="urn:tokedex:file-kek:something-else")
    assert second.kek_id == "urn:tokedex:file-kek:pinned"


def test_there_is_no_ephemeral_fallback_when_the_directory_is_unwritable(tmp_path: Path) -> None:
    """An unavailable KEK is a HARD ERROR — never a per-process key."""
    parent = tmp_path / "locked"
    parent.mkdir(mode=0o500)
    try:
        with pytest.raises(FileKekUnavailableError) as caught:
            FileKeyWrapper(parent / "custody")
        assert "refusing to continue" in str(caught.value)
        assert "per-process key" in str(caught.value)
    finally:
        parent.chmod(0o700)


def test_an_unreadable_existing_file_is_fatal_and_is_not_replaced(kek_dir: Path) -> None:
    """EACCES must NOT be mistaken for "first run" and mint a second KEK on top."""
    wrapper = FileKeyWrapper(kek_dir)
    original = wrapper.path.read_bytes()
    wrapper.path.chmod(0o000)
    try:
        with pytest.raises(FileKekUnavailableError):
            FileKeyWrapper(kek_dir)
    finally:
        wrapper.path.chmod(0o600)
    assert wrapper.path.read_bytes() == original, "custody was not overwritten"


@pytest.mark.parametrize(
    ("payload", "why"),
    [
        ("{not json", "not valid JSON"),
        ('["a list"]', "not a JSON object"),
        ('{"format": "tokedex/credential-envelope/file-kek/v2"}', "an unrecognised format"),
        (
            json.dumps(
                {
                    "format": KEK_FILE_FORMAT,
                    "kekId": "  ",
                    "currentVersion": 1,
                    "generations": {"1": "aa" * 32},
                }
            ),
            "a blank kekId",
        ),
        (
            json.dumps(
                {
                    "format": KEK_FILE_FORMAT,
                    "kekId": "k",
                    "currentVersion": 0,
                    "generations": {"1": "aa" * 32},
                }
            ),
            "currentVersion below the first generation",
        ),
        (
            json.dumps(
                {"format": KEK_FILE_FORMAT, "kekId": "k", "currentVersion": 1, "generations": {}}
            ),
            "no generations at all",
        ),
        (
            json.dumps(
                {
                    "format": KEK_FILE_FORMAT,
                    "kekId": "k",
                    "currentVersion": 1,
                    "generations": {"one": "aa" * 32},
                }
            ),
            "a non-numeric generation key",
        ),
        (
            json.dumps(
                {
                    "format": KEK_FILE_FORMAT,
                    "kekId": "k",
                    "currentVersion": 1,
                    "generations": {"1": "not-hex"},
                }
            ),
            "a generation that is not 256-bit hex",
        ),
        (
            json.dumps(
                {
                    "format": KEK_FILE_FORMAT,
                    "kekId": "k",
                    "currentVersion": 1,
                    "generations": {"1": "AA" * 32},
                }
            ),
            "uppercase hex — a distinct key from its lowercase spelling",
        ),
        (
            json.dumps(
                {
                    "format": KEK_FILE_FORMAT,
                    "kekId": "k",
                    "currentVersion": 3,
                    "generations": {"1": "aa" * 32},
                }
            ),
            "a currentVersion the file does not contain",
        ),
    ],
)
def test_a_malformed_kek_file_is_refused_and_never_overwritten(
    kek_dir: Path, payload: str, why: str
) -> None:
    kek_dir.mkdir(parents=True, mode=0o700)
    path = kek_dir / KEK_FILE_NAME
    path.write_text(payload)
    with pytest.raises(FileKekUnavailableError):
        FileKeyWrapper(kek_dir)
    # THE point of the negative: whatever is in there may be the only thing that
    # can open the stored rows, so it must survive the rejection untouched.
    assert path.read_text() == payload, f"custody was overwritten after {why}"


def test_the_error_never_echoes_key_material(kek_dir: Path) -> None:
    kek_dir.mkdir(parents=True, mode=0o700)
    material = "ab" * 32
    (kek_dir / KEK_FILE_NAME).write_text(
        json.dumps(
            {
                "format": KEK_FILE_FORMAT,
                "kekId": "k",
                "currentVersion": 2,
                "generations": {"1": material},
            }
        )
    )
    with pytest.raises(FileKekUnavailableError) as caught:
        FileKeyWrapper(kek_dir)
    assert material not in str(caught.value)


# ── rotation ─────────────────────────────────────────────────────────────────


def test_rotation_retains_every_older_generation_and_persists_before_use(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    original = seal_envelope(SECRET, ACME, wrapper)
    assert wrapper.kek_versions == [1]

    assert wrapper.rotate_kek() == 2
    assert wrapper.kek_versions == [1, 2]

    # Persisted BEFORE use: a crash right here must not orphan generation 2.
    on_disk = json.loads(wrapper.path.read_text())
    assert on_disk["currentVersion"] == 2
    assert set(on_disk["generations"]) == {"1", "2"}

    # A pre-rotation row still opens — a rotation walk is not atomic.
    assert open_envelope(original, ACME, wrapper) == SECRET

    rewrapped = rewrap_envelope(original, wrapper)
    assert rewrapped.kek_version == 2
    assert rewrapped.ciphertext == original.ciphertext, "customer data untouched"
    assert rewrapped.wrapped_dek != original.wrapped_dek
    assert open_envelope(rewrapped, ACME, wrapper) == SECRET
    assert open_envelope(original, ACME, wrapper) == SECRET


def test_a_rotated_generation_survives_a_restart(kek_dir: Path) -> None:
    first = FileKeyWrapper(kek_dir)
    old = serialize_envelope(seal_envelope(SECRET, ACME, first))
    first.rotate_kek()
    new = serialize_envelope(seal_envelope(SECRET, ACME, first))
    del first

    second = FileKeyWrapper(kek_dir)
    assert second.kek_version == 2
    assert second.kek_versions == [1, 2]
    # BOTH generations open after the restart — losing the old one would be
    # permanent credential loss for every not-yet-rewrapped row.
    assert open_envelope(deserialize_envelope(old), ACME, second) == SECRET
    assert open_envelope(deserialize_envelope(new), ACME, second) == SECRET


def test_the_rotated_file_keeps_its_0600_mode(kek_dir: Path) -> None:
    """The durable replace writes a temp file — its mode must not leak through."""
    wrapper = FileKeyWrapper(kek_dir)
    wrapper.rotate_kek()
    assert stat.S_IMODE(wrapper.path.stat().st_mode) == 0o600
    # And no temp file was left behind holding key material.
    leftovers = [p.name for p in kek_dir.iterdir() if p.name != KEK_FILE_NAME]
    assert leftovers == [], f"custody directory left {leftovers}"


# ── the transplant battery, re-proved on this wrapper ────────────────────────


def test_rejects_a_transplanted_ciphertext(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    acme = seal_envelope(SECRET, ACME, wrapper)
    globex = seal_envelope(b"sk-globex-key", GLOBEX, wrapper)
    with pytest.raises(EnvelopeDecryptionError):
        open_envelope(replace(acme, ciphertext=globex.ciphertext), ACME, wrapper)


def test_rejects_a_transplanted_wrapped_dek(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    acme = seal_envelope(SECRET, ACME, wrapper)
    globex = seal_envelope(b"sk-globex-key", GLOBEX, wrapper)
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(acme, wrapped_dek=globex.wrapped_dek), ACME, wrapper)


def test_rejects_a_forged_kek_identity(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    envelope = seal_envelope(SECRET, ACME, wrapper)
    wrapper.rotate_kek()  # so version 2 exists and is a plausible lie

    for lie in (
        replace(envelope, kek_version=2),
        replace(envelope, kek_version=99),
        replace(envelope, kek_id="urn:tokedex:file-kek:someone-elses"),
    ):
        with pytest.raises(DataKeyNotAuthenticError):
            open_envelope(lie, ACME, wrapper)
    assert open_envelope(envelope, ACME, wrapper) == SECRET


def test_rejects_an_envelope_whose_aad_block_was_rewritten(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    acme = seal_envelope(SECRET, ACME, wrapper)
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(acme, aad=GLOBEX), GLOBEX, wrapper)


def test_mints_a_unique_dek_per_record(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    wrapped = {
        seal_envelope(SECRET, replace(ACME, credential_binding_id=f"b-{i}"), wrapper).wrapped_dek
        for i in range(50)
    }
    assert len(wrapped) == 50


def test_a_truncated_wrapped_dek_is_not_authentic(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    envelope = seal_envelope(SECRET, ACME, wrapper)
    with pytest.raises(DataKeyNotAuthenticError):
        open_envelope(replace(envelope, wrapped_dek=envelope.wrapped_dek[:8]), ACME, wrapper)


# ── concurrency ──────────────────────────────────────────────────────────────


def test_two_wrappers_booting_at_once_adopt_ONE_kek(kek_dir: Path) -> None:
    """The O_EXCL create: a lost race must adopt the winner's key, not clobber it.

    Simulated deterministically rather than with threads — the property under
    test is "the loser re-reads instead of writing", and a thread race would
    assert it only when the interleaving happened to occur.
    """
    winner = FileKeyWrapper(kek_dir)
    stored = serialize_envelope(seal_envelope(SECRET, ACME, winner))

    # A second boot that believes it is first: same code path, file already there.
    loser = FileKeyWrapper(kek_dir, kek_id="urn:tokedex:file-kek:would-have-been-mine")
    assert loser.kek_id == winner.kek_id
    assert open_envelope(deserialize_envelope(stored), ACME, loser) == SECRET


def test_custody_is_created_with_parents(tmp_path: Path) -> None:
    deep = tmp_path / "a" / "b" / "c"
    wrapper = FileKeyWrapper(deep)
    assert wrapper.path.exists()
    assert stat.S_IMODE(deep.stat().st_mode) == 0o700


def test_a_relative_directory_resolves_against_cwd_not_silently_elsewhere(
    kek_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Two earlier defects were both "secrets written to a surprising path"."""
    kek_dir.mkdir(parents=True, mode=0o700)
    monkeypatch.chdir(kek_dir)
    wrapper = FileKeyWrapper("custody")
    assert wrapper.path.resolve() == (kek_dir / "custody" / KEK_FILE_NAME).resolve()
    assert (kek_dir / "custody" / KEK_FILE_NAME).exists()


def test_the_kek_file_is_not_world_or_group_readable(kek_dir: Path) -> None:
    wrapper = FileKeyWrapper(kek_dir)
    mode = stat.S_IMODE(wrapper.path.stat().st_mode)
    assert not mode & (stat.S_IRGRP | stat.S_IROTH | stat.S_IWGRP | stat.S_IWOTH)
    dir_mode = stat.S_IMODE(kek_dir.stat().st_mode)
    assert not dir_mode & (stat.S_IRGRP | stat.S_IROTH | stat.S_IXGRP | stat.S_IXOTH)


def test_the_wrapper_is_usable_through_the_generic_port(kek_dir: Path) -> None:
    from tokedex.credential_envelope import supports_rewrap

    wrapper = FileKeyWrapper(kek_dir)
    assert supports_rewrap(wrapper), "the rotation walk needs the optional half"
    assert os.path.isabs(str(wrapper.path)) or wrapper.path.exists()


def test_concurrent_first_boots_all_succeed_on_ONE_kek(tmp_path: Path) -> None:
    """The first-run race: a peer mid-create must never be seen as a corrupt file.

    The obvious `O_EXCL` then write (what the TS canon does) leaves the file
    EXISTING AND EMPTY between the two syscalls. A second process booting
    concurrently reads "", and hard-fails with "the KEK file is not valid JSON".
    Custody is fine; the replica refuses to start and tells the operator their
    key file is corrupt. Two gateway replicas starting together on a shared
    volume is the ordinary case, not an exotic one.

    Threads rather than a simulated interleaving BECAUSE the bug IS an
    interleaving — a deterministic stand-in would assert the fix rather than the
    property. Repeated, since a single pass could get lucky.
    """
    import threading

    for attempt in range(25):
        custody = tmp_path / f"race-{attempt}"
        start = threading.Barrier(8)
        results: list[object] = []
        lock = threading.Lock()

        def boot(barrier: threading.Barrier = start, where: Path = custody) -> None:
            barrier.wait()
            try:
                outcome: object = FileKeyWrapper(where).kek_id
            except BaseException as error:  # noqa: BLE001 - the failure IS the finding
                outcome = error
            with lock:
                results.append(outcome)

        threads = [threading.Thread(target=boot) for _ in range(8)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

        failures = [r for r in results if isinstance(r, BaseException)]
        assert not failures, f"attempt {attempt}: concurrent boot failed with {failures[0]!r}"
        assert len(set(results)) == 1, f"attempt {attempt}: replicas disagree: {set(results)}"


def test_a_concurrent_boot_never_observes_a_partial_kek_file(tmp_path: Path) -> None:
    """The property behind the test above, asserted directly.

    A reader polling the path while a create is in flight must see either
    nothing or a COMPLETE file — never a zero-length one.
    """
    import threading

    custody = tmp_path / "watched"
    path = custody / KEK_FILE_NAME
    custody.mkdir(parents=True, mode=0o700)
    observations: list[int] = []
    stop = threading.Event()
    started = threading.Event()
    seen = threading.Event()

    def watch() -> None:
        started.set()
        while not stop.is_set():
            try:
                observations.append(path.stat().st_size)
                seen.set()
            except OSError:
                pass  # not there yet — the legal "nothing" observation

    watcher = threading.Thread(target=watch)
    watcher.start()
    try:
        # Poll from before the create starts, so the watcher overlaps it.
        assert started.wait(timeout=HANG_LIMIT_SECONDS), "the watcher thread never started"
        FileKeyWrapper(custody)
        # The create can finish inside one GIL switch interval, before the
        # watcher runs again; let it look at the finished file before stopping.
        assert seen.wait(timeout=HANG_LIMIT_SECONDS), (
            "the watcher never saw the file; the test proved nothing"
        )
    finally:
        stop.set()
        watcher.join()

    assert 0 not in observations, "a zero-length KEK file was observable to a concurrent reader"
    assert set(observations) == {path.stat().st_size}, "only the complete file was ever visible"


# ── a concurrent ROTATION ──────────────────────────────────────
#
# DISTINCT FROM THE CREATE RACE ABOVE, which is two boots publishing two
# different FIRST keys. This is two holders of the SAME key rotating it, and the
# loss is worse — a create race made a boot fail loudly, a rotation race silently
# DELETES a generation that stored rows were sealed under, which is
# unrecoverable.

ROTATION_LOCK_SUFFIX = ".rotate-lock"


def test_a_rotation_from_a_stale_view_must_not_orphan_the_other_holders_generation(
    kek_dir: Path,
) -> None:
    """THE REPRODUCTION, deterministic and single-threaded.

    No timing window is needed, because the staleness is a property of the
    in-memory view, not of an interleaving. Two wrappers load the same file at v1
    — a second gateway process, a CLI verb run beside a running server, a
    rotation walk holding its own handle. ``left`` rotates; ``right``'s view is
    now a version behind.
    """
    left = FileKeyWrapper(kek_dir)
    right = FileKeyWrapper(kek_dir)
    assert left.kek_version == 1
    assert right.kek_version == 1

    left_version = left.rotate_kek()
    left_sealed = seal_envelope(SECRET, ACME, left)
    assert left_sealed.kek_version == left_version

    # BEFORE THE FIX: `right` wrote {1, 2} from its stale in-memory set, so the
    # file's generation 2 became RIGHT's key and `left_sealed` could never be
    # opened again by anything. The version it mints must therefore advance past
    # what is already on disk, not re-mint a number already in use.
    right_version = right.rotate_kek()
    assert right_version != left_version, (
        "the second rotation re-minted a version that already exists on disk"
    )
    right_sealed = seal_envelope(SECRET, GLOBEX, right)

    # The assertion that actually matters — a RESTART, holding nothing but the
    # file, must still open BOTH. This is the "unrecoverable data loss" arm.
    restarted = FileKeyWrapper(kek_dir)
    assert restarted.kek_versions == sorted({1, left_version, right_version})
    assert open_envelope(left_sealed, ACME, restarted) == SECRET, (
        "the first rotation's generation was orphaned"
    )
    assert open_envelope(right_sealed, GLOBEX, restarted) == SECRET, (
        "the second rotation's generation was orphaned"
    )


def test_rotations_are_serialised_across_threads_so_every_generation_survives(
    kek_dir: Path,
) -> None:
    """The concurrent half, which the deterministic test above cannot reach.

    The read-modify-write must be mutually EXCLUSIVE, not merely reloading. Eight
    racers released together into ``rotate_kek()`` — without the lock they
    interleave read→write and generations vanish; with it every racer observes
    its predecessor's file.
    """
    seed = FileKeyWrapper(kek_dir)  # establish custody before the race
    racers = 8
    start = threading.Barrier(racers)
    lock = threading.Lock()
    results: list[dict[str, object]] = []
    failures: list[BaseException] = []
    context = encryption_context_from_aad(ACME)

    def rotate() -> None:
        wrapper = FileKeyWrapper(kek_dir)
        start.wait()
        try:
            version = wrapper.rotate_kek()
            generated = wrapper.generate_data_key(context)
        except BaseException as error:  # noqa: BLE001 - the failure IS the finding
            with lock:
                failures.append(error)
            return
        with lock:
            results.append(
                {
                    "version": version,
                    "plaintext_key": bytes(generated.plaintext_key),
                    "wrapped_key": generated.wrapped_key,
                }
            )

    threads = [threading.Thread(target=rotate) for _ in range(racers)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert not failures, f"racers failed to rotate: {failures[0]!r}"

    # 1. EVERY racer got its OWN version — nobody re-minted a number in use.
    versions = [int(result["version"]) for result in results]  # pyright: ignore[reportArgumentType]
    assert len(set(versions)) == len(versions), f"two racers minted the same generation: {versions}"

    # 2. EVERY generation SURVIVED. This is the sharp one: a lost write shows up
    #    here as a data key a restarted wrapper cannot unwrap.
    restarted = FileKeyWrapper(kek_dir)
    assert restarted.kek_versions == sorted([1, *versions]), "the surviving file lost a generation"
    for index, result in enumerate(results):
        wrapped = result["wrapped_key"]
        assert isinstance(wrapped, bytes)
        identity = with_kek_identity(context, seed.kek_id, int(result["version"]))  # pyright: ignore[reportArgumentType]
        assert bytes(restarted.unwrap_data_key(wrapped, identity)) == result["plaintext_key"], (
            f"racer {index}'s data key no longer unwraps — its generation was orphaned"
        )

    # 3. No lock file or temp file left behind holding key material.
    assert sorted(p.name for p in kek_dir.iterdir()) == [KEK_FILE_NAME], (
        "custody directory has leftovers"
    )


def test_a_held_rotation_lock_fails_LOUD_rather_than_being_stolen(
    kek_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A stale sentinel is an operator-visible failure, never a broken lock.

    Pinned so a later "helpful" timeout-breaker has to argue with it: stealing a
    lock from a merely-slow rotation puts two writers back in and loses a
    generation — trading a recoverable failure (retry the rotation) for the
    unrecoverable one the lock exists to prevent.
    """
    wrapper = FileKeyWrapper(kek_dir)
    sentinel = wrapper.path.parent / f"{wrapper.path.name}{ROTATION_LOCK_SUFFIX}"
    sentinel.write_text("")  # what a process killed mid-rotation leaves behind
    # The real wait is ~2s; shortened so the suite does not pay for it.
    monkeypatch.setattr(durable_publish_module, "_LOCK_ATTEMPTS", 3)

    with pytest.raises(TimeoutError, match=ROTATION_LOCK_SUFFIX):
        wrapper.rotate_kek()

    assert sentinel.exists(), "a failed acquisition must not delete someone else's lock"
    # And the file it guards is untouched: still exactly one generation.
    assert FileKeyWrapper(kek_dir).kek_versions == [1]


def test_a_kek_identity_that_changed_underneath_us_refuses_to_rotate(kek_dir: Path) -> None:
    """A restored backup or another install's file is not ours to extend.

    Rotating would staple a generation onto a key whose identity our envelopes do
    not name, so the generations on disk and the ones we hold would both be
    half-right. Stop and let a human look.
    """
    wrapper = FileKeyWrapper(kek_dir)
    contents = json.loads(wrapper.path.read_text(encoding="utf-8"))
    contents["kekId"] = "urn:tokedex:file-kek:someone-elses-install"
    wrapper.path.write_text(json.dumps(contents), encoding="utf-8")

    with pytest.raises(FileKekUnavailableError, match="different key identity"):
        wrapper.rotate_kek()


# ── permissions are verified AND tightened on every OPEN ──────


def test_a_drifted_kek_file_is_TIGHTENED_on_reopen(kek_dir: Path) -> None:
    """0700/0600 used to be applied only where the path was CREATED.

    Custody that arrives any other way — restored from a backup, unpacked from an
    archive, materialised by config management, copied by an operator, inherited
    through a permissive umask on a pre-existing directory — kept whatever mode
    it came with. A 0644 KEK beside a 0755 directory means every local user can
    read the key that opens the credential rows.
    """
    if os.geteuid() == 0:  # pragma: no cover - CI runs unprivileged
        pytest.skip("root ignores the mode bits these assertions rest on")

    first = FileKeyWrapper(kek_dir)
    sealed = seal_envelope(SECRET, ACME, first)
    kek_dir.chmod(0o755)
    first.path.chmod(0o644)

    reopened = FileKeyWrapper(kek_dir)
    assert open_envelope(sealed, ACME, reopened) == SECRET, "same custody, same key"
    assert stat.S_IMODE(first.path.stat().st_mode) == 0o600, "the KEK is still world-readable"
    assert stat.S_IMODE(kek_dir.stat().st_mode) == 0o700, "the dir is still world-listable"


def test_a_STRICTER_kek_mode_is_left_exactly_as_it_is(kek_dir: Path) -> None:
    """ "Tighten" means tighten. An operator who set 0400 chose that."""
    if os.geteuid() == 0:  # pragma: no cover - CI runs unprivileged
        pytest.skip("root ignores the mode bits these assertions rest on")

    path = FileKeyWrapper(kek_dir).path
    path.chmod(0o400)
    FileKeyWrapper(kek_dir)
    assert stat.S_IMODE(path.stat().st_mode) == 0o400


def test_an_UNREADABLE_kek_file_is_reported_rather_than_silently_repaired(
    kek_dir: Path,
) -> None:
    """Tightening happens AFTER the read, deliberately.

    Doing it first would turn a deliberately unreadable (0000) file into a
    readable one — silently repairing the very state the "custody exists and we
    cannot reach it" arm has to report, which is also the arm that must never
    mint a second KEK on top of an existing one.
    """
    if os.geteuid() == 0:  # pragma: no cover - CI runs unprivileged
        pytest.skip("root ignores the mode bits these assertions rest on")

    path = FileKeyWrapper(kek_dir).path
    path.chmod(0o000)
    try:
        with pytest.raises(FileKekUnavailableError, match="Could not read"):
            FileKeyWrapper(kek_dir)
        assert stat.S_IMODE(path.stat().st_mode) == 0o000, "the unreadable file was repaired"
    finally:
        path.chmod(0o600)


def test_a_kek_that_CANNOT_be_tightened_is_a_hard_error(
    kek_dir: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Fail-closed where it counts: if the mode is STILL too open after the
    attempt, the filesystem cannot express the protection this tier advertises."""
    if os.geteuid() == 0:  # pragma: no cover - CI runs unprivileged
        pytest.skip("root ignores the mode bits these assertions rest on")

    path = FileKeyWrapper(kek_dir).path
    path.chmod(0o644)

    # A filesystem that accepts `chmod` and changes nothing (the shape of a
    # mounted share that does not carry POSIX modes).
    def unchanged(*_args: object, **_kwargs: object) -> None:
        return None

    monkeypatch.setattr(os, "chmod", unchanged)

    with pytest.raises(FileKekUnavailableError, match="restrict permissions"):
        FileKeyWrapper(kek_dir)
