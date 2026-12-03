#!/usr/bin/env bash
# Download public prompt-injection PDF datasets for testing the document integrity scanner.
#
#   mise run datasets:injection                 # both datasets
#   mise run datasets:injection -- bento        # only the BentoUniAcc synthetic set (~32 MB)
#   mise run datasets:injection -- cracked      # only CrackedPDFs (~650 MB)
#
# Files land in $DATASETS_DIR (default: test-data/injection, git-ignored).
#
# WARNING: these files deliberately contain adversarial instructions aimed at AI systems.
# Treat them as untrusted data: let EvalBot's scanner parse them, but don't open them in tools
# that feed their text to an AI assistant, and never commit them. The BentoUniAcc dataset has no
# stated license — keep it local. CrackedPDFs is MIT-licensed.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEST="${DATASETS_DIR:-$ROOT/test-data/injection}"
WHICH="${1:-all}"

case "$WHICH" in
all | bento | cracked) ;;
*)
	echo "usage: $0 [all|bento|cracked]" >&2
	exit 2
	;;
esac

command -v uvx >/dev/null || {
	echo "uvx not found — run 'mise install' (uv is listed in mise.toml)" >&2
	exit 1
}

# Hugging Face's own CLI (latest), run in a throwaway environment.
hf() { uvx --quiet --from huggingface_hub hf "$@"; }

mkdir -p "$DEST"

# Extract a tarball only if every member path is relative and free of '..' (no path traversal),
# and contains no links or device files.
safe_extract() {
	local archive="$1" outdir="$2"
	if tar -tzf "$archive" | grep -Eq '(^/|(^|/)\.\.(/|$))'; then
		echo "refusing to extract $archive: absolute or '..' member paths" >&2
		return 1
	fi
	if tar -tvzf "$archive" | grep -Eq '^[lhbcp]'; then
		echo "refusing to extract $archive: contains links or special files" >&2
		return 1
	fi
	mkdir -p "$outdir"
	tar -xzf "$archive" -C "$outdir" --no-same-owner --no-same-permissions
}

if [[ "$WHICH" == all || "$WHICH" == bento ]]; then
	echo "==> BentoUniAcc/PDF_Injection_Synthetic_Dataset (~32 MB, license not stated — local use only)"
	hf download BentoUniAcc/PDF_Injection_Synthetic_Dataset \
		--repo-type dataset \
		--include "dataset_V4.csv" "dataset_pdfs_V4/*" "README.md" \
		--local-dir "$DEST/bento"
	echo "    $(find "$DEST/bento/dataset_pdfs_V4" -name '*.pdf' | wc -l) PDFs in $DEST/bento"
fi

if [[ "$WHICH" == all || "$WHICH" == cracked ]]; then
	echo "==> volkthienpreecha/crackedpdfs (~650 MB, MIT)"
	# Metadata/labels by pattern, the two large archives by exact name (pattern matching skipped them).
	hf download volkthienpreecha/crackedpdfs \
		--repo-type dataset \
		--include "data/*" "checksums.sha256" "LICENSE*" "README.md" \
		--local-dir "$DEST/crackedpdfs"
	hf download volkthienpreecha/crackedpdfs pdfs/benign.tar.gz pdfs/injected.tar.gz \
		--repo-type dataset \
		--local-dir "$DEST/crackedpdfs"
	(
		cd "$DEST/crackedpdfs"
		if [[ -f checksums.sha256 ]]; then
			echo "    verifying checksums"
			sha256sum --check --ignore-missing --quiet checksums.sha256
		else
			echo "    (no checksums.sha256 published — skipping verification)" >&2
		fi
	)
	shopt -s nullglob
	archives=("$DEST"/crackedpdfs/pdfs/*.tar.gz)
	shopt -u nullglob
	if [[ ${#archives[@]} -eq 0 ]]; then
		echo "no CrackedPDFs archives were downloaded (expected pdfs/benign.tar.gz and pdfs/injected.tar.gz)" >&2
		exit 1
	fi
	for archive in "${archives[@]}"; do
		name="$(basename "$archive" .tar.gz)"
		out="$DEST/crackedpdfs/extracted/$name"
		if [[ -d "$out" && -n "$(ls -A "$out" 2>/dev/null)" ]]; then
			echo "    $name already extracted"
		else
			echo "    extracting $name"
			safe_extract "$archive" "$out"
		fi
	done
	echo "    $(find "$DEST/crackedpdfs/extracted" -name '*.pdf' | wc -l) PDFs in $DEST/crackedpdfs/extracted"
fi

echo "done → $DEST"
