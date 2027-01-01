#!/bin/sh
set -eu
while read -r digest url; do
    file=${url##*/}
    curl --proto '=https' --proto-redir '=https' -fsSL --retry 3 --connect-timeout 15 --max-time 120 -o "$file" "$url"
    echo "$digest  $file" | sha256sum -c -
    tar -xzf "$file"
done < sources.lock
