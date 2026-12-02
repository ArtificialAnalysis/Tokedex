import { readCatalogue } from "../config/catalogue.ts";
import type { CompiledProviderConfiguration } from "@tokedex/provider-configuration";

export async function reviewedCompiledAuthority(): Promise<CompiledProviderConfiguration> {
  return readCatalogue().compiled as CompiledProviderConfiguration;
}
