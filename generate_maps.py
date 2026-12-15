#!/usr/bin/env python3
"""Gera mapas PNG reais a partir dos arquivos wrfout do WRF-ARW.
Produtos: REF (refletividade simulada), MUCAPE, MUCIN, LCL e LFC.
Requer: wrf-python, netCDF4, numpy e matplotlib.
"""
from pathlib import Path
import re
import sys
import numpy as np
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from netCDF4 import Dataset
from wrf import getvar, to_np, latlon_coords

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "maps" / "latest"


def save_map(data, lats, lons, title, unit, filename, cmap, vmin=None, vmax=None):
    arr = np.asarray(data, dtype=float)
    arr = np.squeeze(arr)
    arr = np.ma.masked_invalid(arr)
    fig, ax = plt.subplots(figsize=(10, 8), dpi=140)
    mesh = ax.pcolormesh(to_np(lons), to_np(lats), arr, shading="auto", cmap=cmap,
                         vmin=vmin, vmax=vmax)
    cb = fig.colorbar(mesh, ax=ax, pad=0.02, shrink=0.88)
    cb.set_label(unit)
    ax.set_xlabel("Longitude")
    ax.set_ylabel("Latitude")
    ax.set_title(title)
    ax.grid(alpha=0.2, linewidth=0.5)
    fig.tight_layout()
    fig.savefig(filename, bbox_inches="tight")
    plt.close(fig)


def main():
    run_dir = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else None
    if run_dir is None:
        candidates = sorted((ROOT / "run").glob("*/wrf"), key=lambda p: p.stat().st_mtime, reverse=True)
        run_dir = candidates[0] if candidates else None
    if not run_dir or not run_dir.exists():
        raise SystemExit("ERRO: diretório de saída do WRF não encontrado. Informe: scripts/generate_maps.py /caminho/para/run/AAAAMMDDHH/wrf")
    wrfouts = sorted(run_dir.glob("wrfout_d01_*"))
    if not wrfouts:
        raise SystemExit(f"ERRO: nenhum wrfout_d01_* encontrado em {run_dir}")
    OUT.mkdir(parents=True, exist_ok=True)
    # Evita misturar produtos de ciclos diferentes.
    for old in OUT.glob("*_f[0-9][0-9][0-9].png"):
        old.unlink()
    count = 0
    for path in wrfouts:
        print(f"Processando {path.name}")
        with Dataset(path) as ds:
            try:
                hour = int(round(float(np.asarray(ds.variables["XTIME"][:]).reshape(-1)[0]) / 60.0))
            except Exception:
                # O arquivo WRF normalmente contém um único instante; usa a sequência como fallback.
                hour = count
            suffix = f"f{hour:03d}.png"
            dbz = getvar(ds, "dbz", timeidx=0)
            dbz_np = np.asarray(to_np(dbz))
            if dbz_np.ndim == 3:
                dbz_np = np.nanmax(dbz_np, axis=0)
            lats, lons = latlon_coords(dbz)
            save_map(dbz_np, lats, lons, f"WRF-IMET · Reflectividade simulada · F{hour:03d}",
                     "dBZ", OUT / f"REF_{suffix}", "turbo", 0, 70)
            try:
                cape = getvar(ds, "cape_2d", timeidx=0)
                # wrf-python cape_2d: MCAPE, MCIN, LCL e LFC.
                labels = [("MUCAPE", "J kg⁻¹", "viridis", 0, 5000),
                          ("MUCIN", "J kg⁻¹", "RdBu_r", -500, 0),
                          ("LCL", "m AGL", "plasma", 0, 4000),
                          ("LFC", "m AGL", "magma", 0, 6000)]
                for idx, (name, unit, cmap, vmin, vmax) in enumerate(labels):
                    field = to_np(cape[idx, :, :])
                    save_map(field, lats, lons, f"WRF-IMET · {name} · F{hour:03d}", unit,
                             OUT / f"{name}_{suffix}", cmap, vmin, vmax)
            except Exception as exc:
                print(f"AVISO: cape_2d indisponível em {path.name}: {exc}")
            count += 1
    generated = list(OUT.glob("*_f[0-9][0-9][0-9].png"))
    if not generated:
        raise SystemExit("ERRO: nenhum mapa foi gerado.")
    print(f"OK: {len(generated)} PNG(s) em {OUT}")
    print("Nota: STP e SCP não são calculados por este pós-processador; não serão publicados como se fossem dados reais.")


if __name__ == "__main__":
    main()
