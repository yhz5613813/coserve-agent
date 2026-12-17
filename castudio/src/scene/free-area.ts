/** How far cards marked `data-covers` reach into a canvas host, in CSS pixels. A card spanning most of the width counts as covering the bottom. */
export function coveredArea(host: HTMLElement) {
  const rect = host.getBoundingClientRect(), width = Math.max(rect.width, 1), height = Math.max(rect.height, 1);
  let left = 0, right = 0, bottom = 0;
  for (const card of host.closest('.studio-stage')?.querySelectorAll<HTMLElement>('[data-covers]') ?? []) {
    const cover = card.getBoundingClientRect();
    if (!cover.width || cover.left >= rect.right || cover.top >= rect.bottom) continue;
    if (cover.width > width * 0.7) bottom = Math.max(bottom, Math.min(height * 0.7, rect.bottom - cover.top + 8));
    else if (card.dataset.covers === 'left') left = Math.max(left, cover.right - rect.left + 8);
    else right = Math.max(right, rect.right - cover.left + 8);
  }
  if (left + right > width * 0.8) left = right = 0;
  return { width, height, left, right, bottom, scale: height / Math.min(width - left - right, height - bottom) };
}
