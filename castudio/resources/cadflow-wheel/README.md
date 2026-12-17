# cadflow-wheel — official Windows CadFlow build

`cadflow-0.2.0-cp312-cp312-win_amd64.whl` is the **official** CadFlow 0.2.0
Windows x64 wheel: the upstream `python/cadflow` frontend plus the compiled
`cadflow_core.dll` native backend and the full Open CASCADE (OCCT) 7.9.3
runtime DLL closure, all bundled inside the `cadflow/` package directory.

## Provenance

- Source: <https://github.com/yhz5613813/CadFlow> `main` @ `76b1045`
  (`76b1045813065c0df920a10ecdb50001d9ec1e70`). Upstream still reports
  0.2.0. This build includes G2 fillets, surface blends and surface analysis.
- Built with MSVC 2022 and CMake/Ninja using the upstream OCCT headers
  and import libraries generated from the existing OCCT 7.9.3 DLL exports.
  The bundled OCCT runtime is unchanged.
- Apply `official-windows.patch` to the upstream checkout before building.
  It resolves Windows OCCT import libraries and avoids the Windows `near`
  macro in the surface continuity check.
- `build_wheel_official.ps1` builds the base wheel from the official source;
  `bundle_wheel.py` unpacks it, copies the native DLL closure into `cadflow/`
  and repacks. Both are kept for reproducibility.

## Installing

`pip install --no-deps cadflow-0.2.0-cp312-cp312-win_amd64.whl`

The wheel carries its own DLLs; no `PATH` or `add_dll_directory` setup is
needed — `cadflow/native.py` loads `cadflow_core.dll` from the package
directory and its OCCT dependencies resolve beside it.

Runtime dependencies (installed separately from PyPI, all with Windows wheels):
numpy, rich, cadquery-ocp (>=7.9.3.1), jsonschema, rfc8785, typing-extensions,
py-slvs (==1.0.6), ocp-gordon, marimo, starlette, uvicorn, websockets — see
`resources/parametric/requirements.txt`.

## Licensing

- CadFlow Python/C++ source: MIT — see the wheel's
  `cadflow-0.2.0.dist-info/licenses/LICENSE`.
- Bundled OCCT 7.9.3 runtime libraries: LGPL-2.1 with the OCCT special
  exception — see `NOTICE-OCCT.md`, `LICENSE_LGPL_21.txt` and
  `OCCT_LGPL_EXCEPTION.txt` in this directory. OCCT source:
  <https://github.com/Open-Cascade-SAS/OCCT> (tag V7_9_3).
