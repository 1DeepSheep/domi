export interface ModelCapability {
  id: string;
  isDefault?: boolean;
  hidden?: boolean;
  supportedReasoningEfforts?: Array<{ id: string }>;
  serviceTiers?: Array<{ id: string }>;
}
export function replacementModel<T extends ModelCapability>(models: readonly T[], retiredId?: string, effort?: string, tier?: string): T | undefined;
export function workflowModel<T extends ModelCapability>(models: readonly T[] | undefined, role: "economy" | "premium", options?: { selected?: string; effort?: string; tier?: string }): T;
