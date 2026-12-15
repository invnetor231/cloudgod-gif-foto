#!/usr/bin/env bash
# Pós-processa a saída WRF, gera mapas PNG, atualiza o manifesto e envia ao GitHub.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if ! command -v python3 >/dev/null 2>&1; then
  echo "ERRO: python3 não encontrado." >&2; exit 1
fi
python3 - <<'PY'
mods = ["wrf", "netCDF4", "numpy", "matplotlib"]
missing = []
for mod in mods:
    try: __import__(mod)
    except Exception: missing.append(mod)
if missing:
    print("Dependências ausentes: " + ", ".join(missing))
    print("Instale no ambiente Python do WRF: pip install wrf-python netCDF4 numpy matplotlib")
    raise SystemExit(2)
PY

if [ -n "${WRF_RUN_DIR:-}" ]; then
  RUN_DIR="$WRF_RUN_DIR"
else
  RUN_DIR="$(find "$ROOT/run" -mindepth 2 -maxdepth 2 -type d -name wrf -printf '%T@ %p\n' 2>/dev/null | sort -nr | head -1 | cut -d' ' -f2-)"
fi
[ -n "${RUN_DIR:-}" ] && [ -d "$RUN_DIR" ] || {
  echo "ERRO: saída WRF não encontrada. Defina WRF_RUN_DIR=/caminho/run/AAAAMMDDHH/wrf" >&2; exit 3;
}

python3 "$ROOT/scripts/generate_maps.py" "$RUN_DIR"
PNG_COUNT=$(find "$ROOT/maps/latest" -maxdepth 1 -type f -name '*.png' | wc -l)
[ "$PNG_COUNT" -gt 0 ] || { echo "ERRO: nenhum PNG gerado; manifesto não será alterado." >&2; exit 4; }
python3 "$ROOT/scripts/make_manifest.py"

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || {
  echo "Mapas e manifesto gerados ($PNG_COUNT PNGs), mas esta pasta não é um clone Git. Faça commit/push manualmente.";
  exit 0;
}
git add maps/latest manifest.json
if ! git diff --cached --quiet; then
  git commit -m "Publish WRF forecast maps"
fi
git push origin "${GIT_BRANCH:-main}"
echo "PUBLICADO: $PNG_COUNT mapas enviados ao GitHub. Aguarde o RAW atualizar e recarregue o CLOUDGOD."
