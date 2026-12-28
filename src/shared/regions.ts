export interface RegionOption {
  code: string;
  name: string;
  aliases: string[];
}

export const SUPPORTED_REGIONS: RegionOption[] = [
  { code: "PH", name: "Philippines", aliases: ["philippines", "ph", "filipino"] },
  { code: "SG", name: "Singapore", aliases: ["singapore", "sg"] },
  { code: "US", name: "United States", aliases: ["united states", "u.s.", "u.s.a.", "usa", "us"] },
  { code: "CA", name: "Canada", aliases: ["canada", "ca"] },
  { code: "GB", name: "United Kingdom", aliases: ["united kingdom", "uk", "u.k.", "britain", "gb"] },
  { code: "AU", name: "Australia", aliases: ["australia", "au"] },
  { code: "NZ", name: "New Zealand", aliases: ["new zealand", "nz"] },
  { code: "IN", name: "India", aliases: ["india", "in"] },
  { code: "MY", name: "Malaysia", aliases: ["malaysia", "my"] },
  { code: "ID", name: "Indonesia", aliases: ["indonesia", "id"] },
  { code: "TH", name: "Thailand", aliases: ["thailand", "th"] },
  { code: "VN", name: "Vietnam", aliases: ["vietnam", "vn"] },
  { code: "JP", name: "Japan", aliases: ["japan", "jp"] },
  { code: "KR", name: "South Korea", aliases: ["south korea", "republic of korea", "korea", "kr"] },
  { code: "DE", name: "Germany", aliases: ["germany", "de"] },
  { code: "FR", name: "France", aliases: ["france", "fr"] },
  { code: "NL", name: "Netherlands", aliases: ["netherlands", "nl"] },
  { code: "EU", name: "European Union", aliases: ["european union", "eu", "europe"] },
  { code: "AE", name: "United Arab Emirates", aliases: ["united arab emirates", "uae", "ae"] },
  { code: "GLOBAL", name: "Global / Worldwide", aliases: ["global", "worldwide", "international", "any"] }
];

export const DEFAULT_TARGET_COUNTRIES = ["PH"];

export const REGION_BY_CODE = new Map<string, RegionOption>(
  SUPPORTED_REGIONS.map((r) => [r.code, r])
);

export function normalizeCountryCode(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const upper = trimmed.toUpperCase();
  if (REGION_BY_CODE.has(upper)) return upper;

  const lower = trimmed.toLowerCase();
  for (const region of SUPPORTED_REGIONS) {
    if (region.name.toLowerCase() === lower || region.aliases.includes(lower)) {
      return region.code;
    }
  }

  // Accept any valid 2-letter ISO code even if not in the preset list
  if (/^[A-Z]{2}$/.test(upper)) {
    return upper;
  }

  return null;
}

export function normalizeCountryList(inputs: string[] | null | undefined): string[] {
  if (!inputs || inputs.length === 0) return [...DEFAULT_TARGET_COUNTRIES];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of inputs) {
    const code = normalizeCountryCode(raw);
    if (code && !seen.has(code)) {
      seen.add(code);
      result.push(code);
    }
  }
  return result.length > 0 ? result : [...DEFAULT_TARGET_COUNTRIES];
}

export function formatRegionName(code: string): string {
  return REGION_BY_CODE.get(code.toUpperCase())?.name ?? code.toUpperCase();
}
