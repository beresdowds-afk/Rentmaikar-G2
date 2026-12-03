import { GoogleGenAI } from "@google/genai";

export interface RegionQualificationData {
  region: string;
  countryCode?: string;
  flag?: string;
  ridesharePlatforms: string[];
  postalCodeLabel: string;
  ownerInspectionLabel: string;
  driverPlatformLabel: string;
  additionalNotes?: string[];
  source: "preconfigured" | "ai_search" | "fallback";
}

// Built-in verified baseline platforms for quick lookup
export const KNOWN_REGIONAL_PLATFORMS: Record<string, { platforms: string[]; postalLabel: string; flag?: string }> = {
  usa: { platforms: ["Uber", "Lyft"], postalLabel: "Zip code", flag: "🇺🇸" },
  unitedstates: { platforms: ["Uber", "Lyft"], postalLabel: "Zip code", flag: "🇺🇸" },
  us: { platforms: ["Uber", "Lyft"], postalLabel: "Zip code", flag: "🇺🇸" },
  nigeria: { platforms: ["Bolt", "inDrive"], postalLabel: "Postal code / State", flag: "🇳🇬" },
  ng: { platforms: ["Bolt", "inDrive"], postalLabel: "Postal code / State", flag: "🇳🇬" },
  ghana: { platforms: ["Bolt", "Yango"], postalLabel: "GhanaPost GPS / Postal Code", flag: "🇬🇭" },
  kenya: { platforms: ["Bolt", "Little Cab", "Uber"], postalLabel: "Postal code", flag: "🇰🇪" },
  southafrica: { platforms: ["Uber", "Bolt"], postalLabel: "Postal code", flag: "🇿🇦" },
  unitedkingdom: { platforms: ["Uber", "Bolt"], postalLabel: "Postcode", flag: "🇬🇧" },
  uk: { platforms: ["Uber", "Bolt"], postalLabel: "Postcode", flag: "🇬🇧" },
  canada: { platforms: ["Uber", "Lyft"], postalLabel: "Postal code", flag: "🇨🇦" },
  australia: { platforms: ["Uber", "DiDi"], postalLabel: "Postcode", flag: "🇦🇺" },
  india: { platforms: ["Ola", "Uber"], postalLabel: "PIN code", flag: "🇮🇳" },
  mexico: { platforms: ["Uber", "DiDi"], postalLabel: "Código Postal", flag: "🇲🇽" },
  brazil: { platforms: ["Uber", "99 (DiDi)"], postalLabel: "CEP / Código Postal", flag: "🇧🇷" },
  germany: { platforms: ["Uber", "FreeNow"], postalLabel: "Postleitzahl (PLZ)", flag: "🇩🇪" },
  france: { platforms: ["Uber", "Bolt"], postalLabel: "Code Postal", flag: "🇫🇷" },
  uae: { platforms: ["Careem", "Uber"], postalLabel: "Makani / Postal Code", flag: "🇦🇪" },
  egypt: { platforms: ["inDrive", "Uber", "DiDi"], postalLabel: "Postal code", flag: "🇪🇬" },
};

// Region-partitioned cache prevents cross-region leakage between sequential requests.
const regionQualificationCache = new Map<string, RegionQualificationData>();

export function clearRegionQualificationCache(): void {
  regionQualificationCache.clear();
}

export async function resolveRegionQualification(
  regionName: string,
  options?: { authorizedRegion?: string | null },
): Promise<RegionQualificationData> {
  const cleanKey = (regionName || "").toLowerCase().replace(/[^a-z]/g, "");

  if (options?.authorizedRegion) {
    const authClean = options.authorizedRegion.toLowerCase().replace(/[^a-z]/g, "");
    if (authClean && cleanKey && authClean !== cleanKey) {
      throw new Error("Cross-region AI qualification lookup is not permitted");
    }
  }

  if (!cleanKey) {
    throw new Error("A valid operating region is required");
  }

  const cached = regionQualificationCache.get(cleanKey);
  if (cached) {
    return { ...cached };
  }

  // Check built-in overrides for USA and Nigeria strictly
  if (cleanKey === "usa" || cleanKey === "unitedstates" || cleanKey === "us") {
    const result: RegionQualificationData = {
      region: "USA",
      countryCode: "US",
      flag: "🇺🇸",
      ridesharePlatforms: ["Uber", "Lyft"],
      postalCodeLabel: "Zip code",
      ownerInspectionLabel: "Rideshare inspections (Uber / Lyft)",
      driverPlatformLabel: "Rideshare platform registration page (Uber / Lyft)",
      source: "preconfigured",
    };
    regionQualificationCache.set(cleanKey, result);
    return { ...result };
  }

  if (cleanKey === "nigeria" || cleanKey === "ng") {
    const result: RegionQualificationData = {
      region: "Nigeria",
      countryCode: "NG",
      flag: "🇳🇬",
      ridesharePlatforms: ["Bolt", "inDrive"],
      postalCodeLabel: "Postal code / State",
      ownerInspectionLabel: "Rideshare inspections (Bolt / inDrive)",
      driverPlatformLabel: "Rideshare platform registration page (Bolt / inDrive)",
      source: "preconfigured",
    };
    regionQualificationCache.set(cleanKey, result);
    return { ...result };
  }

  // Attempt Google Gemini AI search with Grounding if API key is present
  const geminiApiKey = process.env.GEMINI_API_KEY;
  if (geminiApiKey) {
    try {
      const ai = new GoogleGenAI({
        apiKey: geminiApiKey,
        httpOptions: {
          headers: {
            "User-Agent": "aistudio-build",
          },
        },
      });

      const prompt = `You are a rideshare regulatory and platform research expert.
Query: Identify the top 2-3 most dominant rideshare platforms operating EXCLUSIVELY in the region/country: "${regionName}".
Do NOT reference, compare, or include laws, currencies, or platforms from any other country or region.
Also determine the standard postal/zip code format name used in "${regionName}".

Output MUST be a JSON object with this exact structure, with NO markdown fences:
{
  "region": "${regionName}",
  "ridesharePlatforms": ["Platform1", "Platform2"],
  "postalCodeLabel": "Postal format name",
  "inspectionDetails": "inspection description or name",
  "summary": "one sentence explaining rideshare market in ${regionName} only"
}`;

      const response = await ai.models.generateContent({
        model: "gemini-3.8-flash",
        contents: prompt,
        config: {
          tools: [{ googleSearch: {} }],
        },
      });

      const responseText = response.text || "";
      const cleaned = responseText
        .replace(/```json/gi, "")
        .replace(/```/g, "")
        .trim();

      const parsed = JSON.parse(cleaned);
      if (Array.isArray(parsed.ridesharePlatforms) && parsed.ridesharePlatforms.length > 0) {
        const platforms = parsed.ridesharePlatforms.slice(0, 3);
        const platformString = platforms.join(" / ");
        const result: RegionQualificationData = {
          region: parsed.region || regionName,
          ridesharePlatforms: platforms,
          postalCodeLabel: parsed.postalCodeLabel || "Postal code",
          ownerInspectionLabel: `Rideshare inspections (${platformString})`,
          driverPlatformLabel: `Rideshare platform registration page (${platformString})`,
          additionalNotes: parsed.summary ? [parsed.summary] : undefined,
          source: "ai_search",
        };
        regionQualificationCache.set(cleanKey, result);
        return { ...result };
      }
    } catch (aiError) {
      console.warn(`[geminiRegionHandler] Gemini AI search failed for region "${regionName}":`, aiError);
    }
  }

  // Fallback to known registry
  const match = KNOWN_REGIONAL_PLATFORMS[cleanKey];
  if (match) {
    const platformString = match.platforms.join(" / ");
    const result: RegionQualificationData = {
      region: regionName,
      flag: match.flag,
      ridesharePlatforms: match.platforms,
      postalCodeLabel: match.postalLabel,
      ownerInspectionLabel: `Rideshare inspections (${platformString})`,
      driverPlatformLabel: `Rideshare platform registration page (${platformString})`,
      source: "fallback",
    };
    regionQualificationCache.set(cleanKey, result);
    return { ...result };
  }

  // Generic fallback strictly scoped to the requested region
  const fallbackResult: RegionQualificationData = {
    region: regionName,
    ridesharePlatforms: ["Uber", "Bolt"],
    postalCodeLabel: "Postal code",
    ownerInspectionLabel: `Rideshare inspections (${regionName} approved platforms)`,
    driverPlatformLabel: `Rideshare platform registration page (${regionName} rideshare account)`,
    source: "fallback",
  };
  regionQualificationCache.set(cleanKey, fallbackResult);
  return { ...fallbackResult };
}
