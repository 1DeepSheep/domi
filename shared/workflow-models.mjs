import requirements from "./model-requirements.json" with { type: "json" };

function familyOf(id) {
  return /^gpt-\d+(?:\.\d+)*-([a-z]+)$/i.exec(id || "")?.[1]?.toLowerCase();
}

function newestFamily(models, family) {
  if (!family) return undefined;
  return models.filter(item => familyOf(item.id) === family)
    .sort((a, b) => b.id.localeCompare(a.id, "en", { numeric: true }))[0];
}

function supports(model, effort, tier) {
  return (!effort || effort === "default" || model.supportedReasoningEfforts?.some(item => (item.id || item.reasoningEffort) === effort))
    && (!tier || ["default", "standard"].includes(tier) || model.serviceTiers?.some(item => item.id === tier));
}

export function replacementModel(models, retiredId, effort, tier) {
  const compatible = models.filter(item => !item.hidden && supports(item, effort, tier));
  return newestFamily(compatible, familyOf(retiredId))
    || compatible.find(item => item.isDefault) || compatible[0];
}

export function workflowModel(models, role, { selected, effort = requirements[role].effort, tier = "default" } = {}) {
  const visible = (models || []).filter(item => item.id && !item.hidden);
  if (!visible.length) throw new Error("Codex model/list 未返回可用模型，请检查当前连接后重试。");
  const explicit = role === "premium" && visible.find(item => item.id === selected);
  if (explicit) {
    if (!supports(explicit, effort)) throw new Error(`所选模型 ${explicit.id} 不支持 ${effort} 推理，请选择支持该强度的模型。`);
    if (!supports(explicit, undefined, tier)) throw new Error(`所选模型 ${explicit.id} 不支持 ${tier} 速度，请调整速度或选择其他模型。`);
    return explicit;
  }
  const compatible = visible.filter(item => supports(item, effort, tier));
  for (const family of requirements[role].families) {
    const model = newestFamily(compatible, family);
    if (model) return model;
  }
  // Unknown generations and provider-specific names use the live recommendation.
  // An economy job must not pick an arbitrary expensive model from the list.
  const fallback = compatible.find(item => item.isDefault) || (role === "premium" && compatible[0]);
  if (fallback) return fallback;
  throw new Error(`当前连接没有适用于${requirements[role].label}的可用模型（推理 ${effort}，速度 ${tier}）。请检查模型和速度设置。`);
}
