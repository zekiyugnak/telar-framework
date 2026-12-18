#!/usr/bin/env bash
# Sourced by tl-telar-external-tools.sh and by its adapters, not run by itself.
#
# withhold_keys: keys and tokens stay readable in the calling shell, but no child process inherits them, also
# not a git hook. Whoever needs one key hands on exactly that one. A pattern, because a compat tool can name
# any variable; the adapters also start every model program with a short list of allowed variables.
withhold_keys() {
  local name
  shopt -s nocasematch
  while IFS= read -r name; do
    if [[ "$name" != SSH_AUTH_SOCK && "$name" =~ KEY|TOKEN|SECRET|PASSW|CREDENTIAL|OAUTH|AUTH(_|$) ]]; then
      export -n "${name?}"
    fi
  done < <(compgen -e)
  shopt -u nocasematch
}
