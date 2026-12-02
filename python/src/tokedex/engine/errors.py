"""Host-neutral errors from compiled planning and serving."""

from __future__ import annotations


class GatewayError(Exception):
    def __init__(
        self, kind: str, message: str, *, code: str | None = None, path: str | None = None
    ) -> None:
        self.kind = kind
        if code is not None:
            self.code = code
        if path is not None:
            self.path = path
        super().__init__(message)


class ResponseContinuationBoundsError(GatewayError):
    status = 413

    def __init__(self) -> None:
        super().__init__(
            type(self).__name__,
            "Response continuation is too large.",
            code="continuation_too_large",
        )


class ResponseContinuationInputTooLargeError(ResponseContinuationBoundsError):
    """The replayable input alone already exceeds the canonical-history allowance."""
