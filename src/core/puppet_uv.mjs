// Pure UV coordinate conversion helpers for Canvas 2D puppet rendering.
// Zero IO, zero node:* imports, <= 140 cols per line.

export function uvToImagePoint(u, v, imgWidth, imgHeight) {
  const safeU = Number.isFinite(u) ? u : 0;
  const safeV = Number.isFinite(v) ? v : 0;
  const safeW = Number.isFinite(imgWidth) ? imgWidth : 0;
  const safeH = Number.isFinite(imgHeight) ? imgHeight : 0;
  return {
    x: safeU * safeW,
    y: (1 - safeV) * safeH,
  };
}

export function uvTrianglesToImagePoints(uvs, triangles, imgWidth, imgHeight) {
  if (!uvs || !triangles) return [];
  const out = [];
  for (let ti = 0; ti + 2 < triangles.length; ti += 3) {
    const i0 = triangles[ti];
    const i1 = triangles[ti + 1];
    const i2 = triangles[ti + 2];
    out.push({
      s0: uvToImagePoint(uvs[2 * i0], uvs[2 * i0 + 1], imgWidth, imgHeight),
      s1: uvToImagePoint(uvs[2 * i1], uvs[2 * i1 + 1], imgWidth, imgHeight),
      s2: uvToImagePoint(uvs[2 * i2], uvs[2 * i2 + 1], imgWidth, imgHeight),
    });
  }
  return out;
}
