const labels: Record<string, string> = {
  length: '长度', width: '宽度', height: '高度', thickness: '厚度', diameter: '直径', radius: '半径',
  inner_diameter: '内径', outer_diameter: '外径', flange_thickness: '法兰厚度', flange_diameter: '法兰直径',
  center_bore_diameter: '中心孔径', bore_diameter: '内孔直径', bolt_hole_count: '螺栓孔数',
  bolt_hole_diameter: '螺栓孔径', bolt_circle_diameter: '分度圆直径', hole_diameter: '孔径',
  hole_count: '孔数', fillet_radius: '圆角半径', wall_thickness: '壁厚', thread_length: '螺纹长度',
};

/** Preserve author labels and declared units. Never infer units from a dimension name. */
export function parameterLabel({ name, label }: { name: string; label: string }) {
  if (label && label !== name) return label;
  const key = name.toLowerCase();
  return Object.hasOwn(labels, key) ? labels[key] : name.replaceAll('_', ' ');
}
