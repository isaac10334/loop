/** Renderer-independent icon identities. References describe intent; hosts resolve resources. */
export type IconRef = (
  | { readonly kind: "symbol"; readonly name: string }
  | { readonly kind: "svg"; readonly assetId: string; readonly path: string }
  | {
      readonly kind: "provider";
      readonly provider: string;
      readonly name: string;
    }
) & {
  readonly size?: "small" | "medium" | "large";
  readonly role?: "decorative" | "image";
  readonly label?: string;
};

export function validateIconRef(value: unknown): IconRef {
  if (!value || typeof value !== "object")
    throw new TypeError("Invalid icon reference");
  const icon = value as IconRef;
  const keys =
    icon.kind === "symbol"
      ? ["name"]
      : icon.kind === "svg"
        ? ["assetId", "path"]
        : icon.kind === "provider"
          ? ["provider", "name"]
          : [];
  if (
    !keys.length ||
    Object.keys(icon).some(
      (key) => !["kind", "size", "role", "label", ...keys].includes(key),
    ) ||
    keys.some(
      (key) =>
        typeof (icon as unknown as Record<string, unknown>)[key] !== "string" ||
        !String((icon as unknown as Record<string, unknown>)[key]).trim() ||
        String((icon as unknown as Record<string, unknown>)[key]).length > 256,
    )
  )
    throw new TypeError("Invalid icon identity");
  if (
    icon.kind === "svg" &&
    (!icon.path.endsWith(".svg") ||
      icon.path.startsWith("/") ||
      icon.path.includes("..") ||
      icon.path.includes("\\") ||
      icon.path.includes(":"))
  )
    throw new TypeError("Invalid SVG asset path");
  if (
    icon.size !== undefined &&
    !["small", "medium", "large"].includes(icon.size)
  )
    throw new TypeError("Invalid icon size");
  if (icon.role !== undefined && !["decorative", "image"].includes(icon.role))
    throw new TypeError("Invalid icon role");
  if (
    icon.label !== undefined &&
    (typeof icon.label !== "string" || icon.label.length > 256)
  )
    throw new TypeError("Invalid icon label");
  if (icon.role === "image" && !icon.label?.trim())
    throw new TypeError("Image icons need accessible labels");
  return structuredClone(icon);
}
