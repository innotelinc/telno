"""Customer-safe model failures carried through the builder event stream."""

from fastapi import HTTPException

from api.errors.failure import DograhFailure
from api.errors.mps import MPS_UNAVAILABLE_PUBLIC_MESSAGE


class BuilderModelError(HTTPException):
    def __init__(
        self, failure: DograhFailure, *, upstream_status_code: int | None = None
    ) -> None:
        status_code = 503
        message = MPS_UNAVAILABLE_PUBLIC_MESSAGE
        if failure.code == "dograh-timeout" or upstream_status_code in {408, 504}:
            status_code = 504
        elif upstream_status_code in {401, 403}:
            status_code = upstream_status_code
            message = (
                "The model provider rejected the builder's API key. "
                "Check the provider connection on the Models page, then try again."
            )
        elif upstream_status_code == 402:
            status_code = 402
            message = (
                "The model provider refused the builder's request for lack of credits."
            )
        elif upstream_status_code == 429:
            status_code = 429
            message = "The model provider is rate limiting the builder. Try again later."
        elif upstream_status_code is not None and 400 <= upstream_status_code < 500:
            status_code = upstream_status_code
            message = (
                "The model provider rejected the builder request "
                f"(HTTP {upstream_status_code})."
            )
        super().__init__(status_code=status_code, detail=message)
        self.error_code = failure.code
        self.retryable = failure.retryable
        self.upstream_status_code = upstream_status_code

    def event(self) -> dict:
        return {
            "type": "error",
            "message": self.detail,
            "status_code": self.status_code,
            "error_code": self.error_code,
            "retryable": self.retryable,
            "upstream_status_code": self.upstream_status_code,
        }
