# cadflow-wheel — official Windows CadFlow build

`cadflow-0.2.0-cp312-cp312-win_amd64.whl` is the **official** CadFlow 0.2.0
Windows x64 wheel: the upstream `python/cadflow` frontend plus the compiled
`cadflow_core.dll` native backend and the full Open CASCADE (OCCT) 7.9.3
runtime DLL closure, all bundled inside the `cadflow/` package directory.

## Provenance

- Source: <https://github.com/yhz5613813/CadFlow> `main` @ `8d377be`
  (`8d377be5e0fb785b2a41b3de93f592d3c5715a70`). Upstream still reports
  0.2.0. This build adds verified spline fits and fixes revolved profiles.
- Built with MSVC 2022 and CMake/Ninja using the upstream OCCT headers
  and import libraries generated from the existing OCCT 7.9.3 DLL exports.
  The bundled OCCT runtime is unchanged.
- Run `build-native.cmd <directory-containing-OCCT-DLLs>` from a clean
  checkout of that commit. Windows import library support is now upstream.
  Unpack the previous 0.2.0 wheel with `python -m wheel unpack`, refresh
  `cadflow/` from `python/cadflow/`, `cadflow/include/cadflow_core.h` from
  `native/include/` and `cadflow/cadflow_core.dll` from `out/`, then run
  `python -m wheel pack`. Preserve the OCCT libraries and scene contracts.
  The older patch and D-drive build scripts apply only to the previous revision.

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
