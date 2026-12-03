/**
 * Pure-JS CryEngine .mtl XML parser.
 * Extracts submaterials, shader flags (SplitSpecular, AlphaTest, Cut, Humanskin),
 * and referenced texture paths (Diffuse, Normalmap, Specular, Custom, SubSurface).
 */

function parseRgb(str, fallback = [1, 1, 1]) {
  if (!str) return fallback;
  const parts = str.split(",").map((s) => Number.parseFloat(s.trim()));
  if (parts.length < 3 || parts.some((n) => Number.isNaN(n))) return fallback;
  return [parts[0], parts[1], parts[2]];
}

function parseNum(str, fallback) {
  if (!str) return fallback;
  const n = Number.parseFloat(str);
  return Number.isNaN(n) ? fallback : n;
}

export function normalizeGamePath(rawPath) {
  let p = (rawPath || "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (p && !p.toLowerCase().startsWith("game/")) {
    p = "game/" + p;
  }
  return p.toLowerCase();
}

export function parseMtl(xmlText) {
  const doc = new DOMParser().parseFromString(xmlText, "text/xml");
  const subNodes = doc.querySelectorAll("SubMaterials > Material");
  const materials = [];

  subNodes.forEach((el, index) => {
    const name = el.getAttribute("Name") || `Material_${index}`;
    const shader = el.getAttribute("Shader") || "Illum";
    const shaderLow = shader.toLowerCase();
    const gmStr = el.getAttribute("GenMask") || "0";
    let genmask = 0n;
    try {
      genmask = BigInt("0x" + gmStr);
    } catch {
      genmask = 0n;
    }

    const isCut = shaderLow === "cut";
    const isSkin = shaderLow === "humanskin";
    const splitSpecular =
      (shaderLow === "illum" || shaderLow === "metal" || shaderLow === "layeredmaterial") &&
      (genmask & 0x10n) !== 0n;

    const textures = [];
    el.querySelectorAll("Textures > Texture").forEach((tEl) => {
      const map = tEl.getAttribute("Map") || "";
      const file = tEl.getAttribute("File") || "";
      if (!file) return;
      const mapLow = map.toLowerCase();
      if (
        mapLow === "diffuse" ||
        mapLow === "normalmap" ||
        mapLow === "bumpmap" ||
        mapLow === "specular" ||
        mapLow === "subsurface" ||
        mapLow === "[1] custom" ||
        mapLow === "custom"
      ) {
        textures.push({
          map,
          mapLow,
          file,
          normalizedPath: normalizeGamePath(file),
          fileName: file.replace(/\\/g, "/").split("/").pop() || file,
        });
      }
    });

    materials.push({
      index,
      name,
      shader,
      isCut,
      isSkin,
      visible: !isCut,
      splitSpecular,
      diffuseColor: parseRgb(el.getAttribute("Diffuse"), [1, 1, 1]),
      specularColor: parseRgb(el.getAttribute("Specular"), [1, 1, 1]),
      specularLevel: parseNum(el.getAttribute("SpecularLevel"), 1.0),
      shininess: parseNum(el.getAttribute("Shininess"), 32.0),
      alphaTest: parseNum(el.getAttribute("AlphaTest"), 0.0),
      textures,
      diffuseKey: null,
      normalKey: null,
      specularKey: null,
    });
  });

  return materials;
}
