"""Account rows served through a reviewed client lane.

A host row's implementation id is derived from its provider (``<provider>.openai-compatible``);
an account row's, such as Vertex's OpenAI endpoint, is its own. It lives here, below the codecs
that recognise the lane and the engine that installs the row, so both read one definition.
"""

from __future__ import annotations

# Partner models on Vertex AI's OpenAI endpoint, served by the reviewed Chat lane.
VERTEX_CHAT_IMPLEMENTATION = "openai-compatible.vertex"
