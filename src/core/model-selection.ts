import type { ModelCatalogEntry } from "./contracts/models.ts";

/** Catalog order is the host's recommendation order; Auto remains a normal row. */
export function providerModels(models: readonly ModelCatalogEntry[], provider: string): ModelCatalogEntry[] {
	return models.filter((model) => model.provider === provider);
}

export function availableModelProviders(models: readonly ModelCatalogEntry[]): string[] {
	return [...new Set(models.map((model) => model.provider))];
}

export function modelForProvider(models: readonly ModelCatalogEntry[], provider: string, rememberedId?: string): ModelCatalogEntry | undefined {
	const available = providerModels(models, provider);
	return available.find((model) => model.id === rememberedId) ?? available[0];
}
