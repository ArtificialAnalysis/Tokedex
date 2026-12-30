"""How long a test waits for something that must happen.

It only catches a hang. The first canonical call also loads its schema
validator, which can outlast a tight budget on a busy runner, so a test never
sets a shorter wait of its own.
"""

HANG_LIMIT_SECONDS = 30
