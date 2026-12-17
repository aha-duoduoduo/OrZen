identity() {
  local file="$HOST_DIR/identity.xcconfig" value name
  [[ -f "$file" ]] || file="$HOST_DIR/bin/identity.xcconfig"
  [[ -f "$file" ]] || file="$HOST_DIR/../Config/identity.xcconfig"
  value="$(sed -n "s|^$1[[:space:]]*=[[:space:]]*||p" "$file" | sed 's|//.*||; s/[[:space:]]*$//' | tail -1)"
  while [[ "$value" =~ \$\(([A-Z0-9_]+)\) ]]; do
    name="${BASH_REMATCH[1]}"
    value="${value//\$($name)/$(identity "$name")}"
  done
  [[ -n "$value" ]] || { echo "$file 缺少 $1" >&2; return 1; }
  printf '%s\n' "$value"
}
