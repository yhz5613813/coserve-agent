"""Render inspected geometry or a candidate STEP with its display colors."""
import io
from math import asin, degrees, isfinite, sqrt
from pathlib import Path

from cadflow.inspect.brep import render_shape_views_rpath
from OCP.TopoDS import TopoDS_Shape
from PIL import Image, ImageChops, ImageDraw, ImageFont


# Orthographic cameras in row-major order, looking toward the model center.
# Eye directions are (+X,-Y,+Z), +Z, -Y, +X. Top uses +Y up, the others +Z.
VIEWS = (
    (degrees(asin(1 / sqrt(3))), -45, "isometric"),
    (90, -90, "top / X-Y"),
    (0, -90, "front / X-Z"),
    (0, 0, "right / Y-Z"),
)
# Screen right/up after bottom roll: +X/-Y, -X/+Z, -Y/+Z.
OPPOSITE_VIEWS = (
    (-degrees(asin(1 / sqrt(3))), 135, "opposite-isometric"),
    (-90, 90, ""),
    (0, 90, "back / -X +Z"),
    (0, 180, "left / -Y +Z"),
)
BOTTOM_LABEL = "bottom / +X -Y"


def load_candidate(source: Path):
    """Index the underlying STEP transfer in inspection order, keeping located XCAF styles."""
    from cad_inspect import disk_path
    from cadflow.inspect.brep import index_shape_rbrepmodel
    from OCP.IFSelect import IFSelect_RetDone
    from OCP.STEPCAFControl import STEPCAFControl_Reader
    from OCP.STEPConstruct import STEPConstruct_ExternRefs
    from OCP.TCollection import TCollection_ExtendedString
    from OCP.TDF import TDF_LabelSequence
    from OCP.TDocStd import TDocStd_Document
    from OCP.TopLoc import TopLoc_Location
    from OCP.XCAFDoc import XCAFDoc_DocumentTool
    from OCP.XCAFPrs import XCAFPrs, XCAFPrs_IndexedDataMapOfShapeStyle

    reader = STEPCAFControl_Reader()
    reader.SetColorMode(True)
    if reader.ReadStream(source.name, io.BytesIO(disk_path(source).read_bytes())) != IFSelect_RetDone:
        raise ValueError("Could not parse STEP geometry")
    geometry = reader.ChangeReader()
    geometry.SetSystemLengthUnit(1.0)
    styles = XCAFPrs_IndexedDataMapOfShapeStyle()
    # Candidate jobs own only one file. Keep the embedded geometry path for
    # multi-file assemblies so XCAF transfer cannot follow external references.
    references = STEPConstruct_ExternRefs(geometry.WS())
    references.LoadExternRefs()
    if references.NbExternRefs():
        if geometry.TransferRoots() < 1 or not geometry.NbShapes():
            raise ValueError("STEP transferred no geometry")
        return index_shape_rbrepmodel(geometry.OneShape()), styles
    document = TDocStd_Document(TCollection_ExtendedString("BinXCAF"))
    if not reader.Transfer(document) or not reader.Reader().NbShapes():
        raise ValueError("STEP transferred no geometry")
    roots = TDF_LabelSequence()
    XCAFDoc_DocumentTool.ShapeTool_s(document.Main()).GetFreeShapes(roots)
    for i in range(1, roots.Length() + 1):
        XCAFPrs.CollectStyleSettings_s(roots.Value(i), TopLoc_Location(), styles)
    return index_shape_rbrepmodel(reader.Reader().OneShape()), styles


def candidate_colors(shape, styles):
    """Map located styles to the selected mesh's one-based face traversal. Keep faces opaque."""
    from OCP.Quantity import Quantity_TOC_sRGB
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopTools import TopTools_IndexedMapOfShape

    # Apply broad styles first so explicit surface colors override solid colors.
    faces = TopTools_IndexedMapOfShape()
    palette = {}
    for i in sorted(range(1, styles.Extent() + 1), key=lambda i: int(styles.FindKey(i).ShapeType())):
        style = styles.FindFromIndex(i)
        if not style.IsVisible() or not style.IsSetColorSurf():
            continue
        rgba = (*style.GetColorSurf().Values(Quantity_TOC_sRGB), 1.0)
        explorer = TopExp_Explorer(styles.FindKey(i), TopAbs_FACE)
        while explorer.More():
            palette[faces.Add(explorer.Current())] = rgba
            explorer.Next()
    colors = {}
    if palette:
        explorer = TopExp_Explorer(shape, TopAbs_FACE)
        index = 1
        while explorer.More():
            color = palette.get(faces.FindIndex(explorer.Current()))
            if color is not None:
                colors[index] = color
            index += 1
            explorer.Next()
    return colors or None


class InvisibleLabel(ValueError):
    """A requested body has no unambiguous marker position in this frame."""


def _surface(shape, face_colors, labels):
    """Carry a small label slot through tessellation, including skipped faces."""
    from cadflow._engine.geometry.inspection.brep import render
    from OCP.TopAbs import TopAbs_FACE
    from OCP.TopExp import TopExp_Explorer
    from OCP.TopTools import TopTools_IndexedMapOfShape
    from vtk.util.numpy_support import vtk_to_numpy

    if not labels:
        return render._mesh_polydata([shape], 0.02, 0.1, face_colors=face_colors), None
    faces = TopTools_IndexedMapOfShape()
    slots = {}
    for slot, body in enumerate(labels.values(), 1):
        explorer = TopExp_Explorer(body, TopAbs_FACE)
        while explorer.More():
            key = faces.Add(explorer.Current())
            slots[key] = slot if key not in slots else 0
            explorer.Next()
    # The candidate is always opaque. Use alpha only to transfer face IDs to
    # triangles, then restore it before the first render.
    colors = dict(face_colors or {})
    explorer = TopExp_Explorer(shape, TopAbs_FACE)
    index = 1
    while explorer.More():
        slot = slots.get(faces.FindIndex(explorer.Current()))
        if slot:
            rgb = colors.get(index, (0.55, 0.64, 0.73))[:3]
            colors[index] = (*rgb, slot / 255)
        explorer.Next()
        index += 1
    surface = render._mesh_polydata([shape], 0.02, 0.1, face_colors=colors)
    rgba = vtk_to_numpy(surface.GetCellData().GetScalars())
    ids = rgba[:, 3].copy()
    ids[ids == 255] = 0
    rgba[:, 3] = 255
    if not face_colors:
        surface.GetCellData().SetScalars(None)
    return surface, ids


def _annotate(output, surface, ids, labels, view_set):
    """One depth-tested ID pass on the exact saved cameras. Mark each ID once."""
    import numpy as np
    from cadflow._engine.geometry.inspection.brep import render
    from vtk.util.numpy_support import numpy_to_vtk, vtk_to_numpy

    vtk, _, _ = render._vtk_modules()
    window = render._OFFSCREEN_WINDOW
    surface.GetCellData().SetScalars(numpy_to_vtk(np.repeat(ids[:, None], 3, axis=1), deep=True))
    actor = render._surface_actor(surface, (0, 0, 0), 1.0)
    actor.GetProperty().LightingOff()
    for renderer in window.GetRenderers():
        renderer.RemoveAllViewProps()
        renderer.GradientBackgroundOff()
        renderer.SetBackground(0, 0, 0)
        renderer.SetUseFXAA(False)
        renderer.AddActor(actor)
    window.Render()
    capture = vtk.vtkWindowToImageFilter()
    capture.SetInput(window)
    capture.ReadFrontBufferOff()
    capture.ShouldRerenderOff()
    capture.Update()
    pixels = vtk_to_numpy(capture.GetOutput().GetPointData().GetScalars())
    mask = pixels[:, 0].reshape(1200, 1600)[::-1].copy()
    if view_set == "opposite":
        mask[:600, 800:] = mask[:600, 800:][::-1, ::-1]

    with Image.open(output) as source:
        image = source.convert("RGB")
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=18)
    width, height = (1600, 1200) if view_set == "detail" else (800, 600)
    tiles = [(x, y) for y in range(0, 1200, height) for x in range(0, 1600, width)]
    anchors = {}
    for slot, index in enumerate(labels, 1):
        visible = mask == slot
        # Prefer an interior pixel near the visible centroid, including on
        # hollow or partially hidden bodies whose centroid misses the surface.
        interiors = {}
        for x, y in tiles:
            tile = visible[y:y+height, x:x+width]
            interiors[x, y] = (tile[1:-1, 1:-1] & tile[1:-1, :-2] & tile[1:-1, 2:]
                               & tile[:-2, 1:-1] & tile[2:, 1:-1])
        x, y = max(tiles, key=lambda origin: interiors[origin].sum())
        rows, cols = np.nonzero(interiors[x, y])
        if not rows.size:
            raise InvisibleLabel(f"Body {index} is not visible in this view")
        nearest = ((rows - rows.mean())**2 + (cols - cols.mean())**2).argmin()
        anchors[index] = x + 1 + int(cols[nearest]), y + 1 + int(rows[nearest])

    occupied = []
    for index, (u, v) in anchors.items():
        x, y = u // width * width, v // height * height
        half = max(14, int(font.getlength(str(index)) / 2) + 7)
        for distance in (32, 64, 96, 128):
            for dx, dy in ((1, -1), (-1, -1), (1, 1), (-1, 1), (0, -1), (0, 1)):
                a, b = u + dx * distance, v + dy * distance
                if not (x + half < a < x + width - half and y + 15 < b < y + height - (52 if height == 600 else 15)):
                    continue
                if any(abs(a - px) < half + ph + 4 and abs(b - py) < 34 for px, py, ph in occupied):
                    continue
                if any(abs(a - px) < half + 6 and abs(b - py) < 20 for px, py in anchors.values()):
                    continue
                occupied.append((a, b, half))
                ink = "#152c44"
                draw.line((u, v, a, b), fill="white", width=4)
                draw.line((u, v, a, b), fill=ink, width=2)
                draw.ellipse((u-4, v-4, u+4, v+4), fill=ink, outline="white", width=2)
                draw.rounded_rectangle((a-half, b-14, a+half, b+14), 7, fill=ink, outline="white", width=2)
                draw.text((a, b), str(index), font=font, fill="white", anchor="mm")
                break
            else:
                continue
            break
        else:
            raise InvisibleLabel(f"No room for body {index} label")
    image.save(output)


def _check_camera(camera):
    vectors = {"position", "target", "up"}
    if not isinstance(camera, dict) or set(camera) not in (vectors | {"height"}, vectors | {"viewAngle"}):
        raise ValueError("Specify position, target, up and exactly one of height or viewAngle")
    for key in vectors:
        if not isinstance(camera[key], list) or len(camera[key]) != 3:
            raise ValueError(f"Expected XYZ for {key}")
    scale = camera["height"] if "height" in camera else camera["viewAngle"]
    values = [scale, *camera["position"], *camera["target"], *camera["up"]]
    if any(type(v) not in (int, float) or not isfinite(v) for v in values):
        raise ValueError("Expected finite camera numbers")
    if scale <= 0 or ("viewAngle" in camera and not 1 <= scale <= 150):
        raise ValueError("Expected positive frame height or vertical field of view in [1, 150]")


def render_detail(shape: TopoDS_Shape, output: Path, camera: dict, *, face_colors=None, labels=None) -> Path:
    """Render one opaque full-model view. Camera coordinates and frame height are in mm."""
    import numpy as np
    from cadflow._engine.geometry.inspection.brep import render
    from vtk.util.numpy_support import vtk_to_numpy

    if output.exists():
        raise FileExistsError("Candidate image already exists")
    _check_camera(camera)
    eye = np.asarray(camera["position"], dtype=float)
    gaze = camera["target"] - eye
    up = np.asarray(camera["up"], dtype=float)
    right = np.cross(gaze, up)
    if not np.isfinite(right).all() or not np.any(right):
        raise ValueError("Camera needs distinct position and target and a nonparallel up vector")

    vtk, _, _ = render._vtk_modules()
    surface, ids = _surface(shape, face_colors, labels)
    if surface is None or not surface.GetNumberOfPoints():
        raise ValueError("No candidate surface")
    # A positive depth for every vertex places the eye outside the whole mesh.
    # Fit both planes to the full scene, never the target or a local selection.
    depths = (vtk_to_numpy(surface.GetPoints().GetData()) - eye) @ (gaze / np.linalg.norm(gaze))
    near, far = float(depths.min()), float(depths.max())
    if not 0 < near <= far < float("inf"):
        raise ValueError("Move the camera back until the whole model is in front of it")

    window = render._offscreen_window(1600, 1200)
    renderer = vtk.vtkRenderer()
    window.AddRenderer(renderer)
    renderer.SetBackground(0.94, 0.96, 0.98)
    renderer.AddActor(render._surface_actor(surface, (0.55, 0.64, 0.73), 1.0))
    edges = render._edge_polydata([shape], deflection=0.02)
    if edges is not None:
        renderer.AddActor(render._line_actor(edges, (0.16, 0.21, 0.27), 1.0))
    view = renderer.GetActiveCamera()
    view.SetPosition(*eye)
    view.SetFocalPoint(*camera["target"])
    view.SetViewUp(*up)
    view.OrthogonalizeViewUp()
    if "height" in camera:
        view.ParallelProjectionOn()
        view.SetParallelScale(camera["height"] / 2)
    else:
        view.ParallelProjectionOff()
        view.SetViewAngle(camera["viewAngle"])
    view.SetClippingRange(near * 0.5, far * 1.01)
    window.Render()

    # A tightly framed flat face can fill the image with a single color.
    depth = vtk.vtkWindowToImageFilter()
    depth.SetInput(window)
    depth.SetInputBufferTypeToZBuffer()
    depth.ReadFrontBufferOff()
    depth.ShouldRerenderOff()
    depth.Update()
    if depth.GetOutput().GetScalarRange()[0] >= 1:
        raise ValueError("No candidate geometry in the requested frame")
    render._write_window(window, output)
    if labels:
        _annotate(output, surface, ids, labels, "detail")
    return output


def render_reference_views(shape: TopoDS_Shape, output_png: str | Path, *, view_set="primary", face_colors=None, labels=None) -> Path:
    """Write one 2×2 PNG to a fresh job path. Raise if any view is unavailable."""
    views = {"primary": VIEWS, "opposite": OPPOSITE_VIEWS}[view_set]
    output = Path(output_png)
    if output.exists():
        raise FileExistsError("Reference image already exists")
    options = dict(views=views, title="", image_size=(16, 12), dpi=100)
    if face_colors or labels:
        from cadflow._engine.geometry.inspection.brep import render

        surface, ids = _surface(shape, face_colors, labels)
        edges = render._edge_polydata([shape], deflection=0.02)
        render._render_polydata_views(surface, output, brep_edge_polydata=edges, **options)
    else:
        render_shape_views_rpath(shape, output, show_brep_edges=True, linear_deflection=0.02,
                                 angular_deflection=0.1, **options)
    with Image.open(output) as image:
        if image.format != "PNG" or image.size != (1600, 1200):
            raise ValueError("Invalid reference image")
        for index, (_, _, label) in enumerate(views):
            x, y = index % 2 * 800, index // 2 * 600
            # Compare each row with its left margin, excluding captions. Allow
            # background dithering but keep even a one-pixel edge-on projection.
            tile = image.crop((x, y, x + 800, y + 550)).convert("L")
            background = tile.crop((0, 0, 1, tile.height)).resize(tile.size, Image.Resampling.NEAREST)
            if ImageChops.difference(tile, background).getextrema()[1] <= 3:
                raise ValueError(f"Reference view unavailable: {label or BOTTOM_LABEL}")
        if view_set == "opposite":
            # CadFlow fixes both polar views to +Y up. Roll the entire unlabelled
            # bottom projection 180° so +X points right and -Y points up.
            box = (800, 0, 1600, 600)
            image.paste(image.crop(box).transpose(Image.Transpose.ROTATE_180), box)
            ImageDraw.Draw(image).text((816, 566), BOTTOM_LABEL, fill="#141c26", font=ImageFont.load_default(size=17))
            image.save(output)
    if labels:
        _annotate(output, surface, ids, labels, view_set)
    return output
