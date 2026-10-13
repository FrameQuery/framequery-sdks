from __future__ import annotations

import platform

from ._version import __version__

DEFAULT_BASE_URL = "https://api.framequery.com/v1/api"
DEFAULT_TIMEOUT = 60.0
DEFAULT_MAX_RETRIES = 3
DEFAULT_WAIT_TIMEOUT = 7200.0

# Retry policy (DESIGN.md section 7).
INITIAL_BACKOFF = 0.5
MAX_BACKOFF = 8.0
BACKOFF_JITTER = 0.25
MAX_RETRY_AFTER = 60.0

# Polling policy (DESIGN.md section 8).
POLL_INITIAL = 2.0
POLL_GROWTH = 1.5
POLL_MAX = 30.0
POLL_MIN = 2.0

# Upload policy (DESIGN.md section 9).
CHUNK_GRANULARITY = 256 * 1024
DEFAULT_CHUNK_SIZE = 16 * 1024 * 1024
DEFAULT_RESUMABLE_THRESHOLD = 32 * 1024 * 1024
UPLOAD_MAX_RETRIES = 5
UPLOAD_TIMEOUT = 600.0
STREAM_PIECE = 1024 * 1024

ENV_API_KEY = "FRAMEQUERY_API_KEY"
ENV_BASE_URL = "FRAMEQUERY_BASE_URL"
ENV_WEBHOOK_SECRET = "FRAMEQUERY_WEBHOOK_SECRET"
ENV_LOG = "FRAMEQUERY_LOG"

ERROR_DOCS_URL = "https://framequery.com/docs/errors#"

_RUNTIME = f"{platform.python_implementation()} {platform.python_version()}"
USER_AGENT = f"framequery-python/{__version__} ({_RUNTIME}; {platform.system() or 'unknown'})"
