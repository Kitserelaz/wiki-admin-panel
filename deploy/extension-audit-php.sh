#!/bin/sh
set -eu

# Keep the audit helpers isolated from php.ini. Ubuntu packages tokenizer as a shared module.
if [ "${1:-}" = -n ] && ! /usr/bin/php -n -r 'exit(extension_loaded("tokenizer") ? 0 : 1);'; then
    shift
    exec /usr/bin/php -n -d extension=tokenizer "$@"
fi
exec /usr/bin/php "$@"
