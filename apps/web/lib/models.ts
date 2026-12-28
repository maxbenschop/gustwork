/** Model pickers live in ./policy (`modelOptions`): they only list what the workspace's team may use. */
export interface ModelOption {
  value: string; // "<providerId>::<model>"
  label: string;
}

export function parseModel(value: string): { providerId: string; model: string } {
  const [providerId, model] = value.split("::");
  if (!providerId || !model) throw new Error("pick a model (add one under Settings → Models)");
  return { providerId, model };
}
