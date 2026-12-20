// Unit-of-measure model for Harbor products.
//
// A Harbor item is rarely "one thing you buy." Each item carries a `UOMs[]`
// array — the distinct ways you can purchase it (Each, Sales Pack, Case,
// Carton…). Each option has its own price, its own pack size (how many
// individual retail pieces it contains), its own suggested retail price, and
// its own ordering rules (minimum quantity, order multiples).
//
// Agents need to reason about this directly: "add 2 cases" is not the same as
// "add 2 units," and a case of 6 means 6 pieces hit the shelf. This module
// turns the raw Harbor UOM payload into a clean, self-describing structure and
// resolves the loose words an agent might use ("case", "each", "a pack") onto
// the actual buying option for a given item.
function pick(source, keys) {
    for (const key of keys) {
        if (source && source[key] !== undefined && source[key] !== null)
            return source[key];
    }
    return undefined;
}
function num(value) {
    if (value === undefined || value === null || value === "")
        return undefined;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
}
function round(value, places = 2) {
    if (value === undefined)
        return undefined;
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
}
// Harbor UOM codes → human-readable names. Codes seen in production:
// EA (each), SP (sales pack / sleeve), CS (case / master case), CT (carton).
// Unknown codes fall back to the raw code so nothing is ever hidden.
const UOM_NAMES = {
    EA: "Each",
    EACH: "Each",
    SP: "Sales Pack",
    CS: "Case",
    CT: "Carton",
    CA: "Case",
    BX: "Box",
    DZ: "Dozen",
    PK: "Pack",
    PC: "Piece",
    LB: "Pound",
    BG: "Bag",
    RL: "Roll"
};
// Loose words an agent (or a human relayed through one) might use, mapped onto
// canonical Harbor codes. Resolution also checks the item's actual UOM names,
// so this only needs to cover the universal vocabulary.
const UOM_ALIASES = {
    each: "EA",
    ea: "EA",
    single: "EA",
    singles: "EA",
    unit: "EA",
    units: "EA",
    piece: "EA",
    pieces: "EA",
    individual: "EA",
    "1": "EA",
    pack: "SP",
    packs: "SP",
    "sales pack": "SP",
    salespack: "SP",
    sleeve: "SP",
    "inner pack": "SP",
    innerpack: "SP",
    inner: "SP",
    sp: "SP",
    case: "CS",
    cases: "CS",
    cs: "CS",
    "full case": "CS",
    "master case": "CS",
    "sales case": "CS",
    master: "CS",
    carton: "CT",
    cartons: "CT",
    ct: "CT"
};
export function nameForUom(code) {
    if (!code)
        return undefined;
    return UOM_NAMES[String(code).toUpperCase()] ?? String(code);
}
function rawUoms(item) {
    const uoms = pick(item, ["UOMs", "UnitsOfMeasure", "Uoms"]);
    return Array.isArray(uoms) ? uoms : [];
}
// Turn one raw Harbor UOM record into a normalized buying option.
//
// Harbor prices a UOM as: NetPrice = UnitPrice − DealAmount. We treat the net
// price as what the customer actually pays (the headline `unitPrice`), keep the
// undiscounted list as `regularPrice`, and derive per-piece cost from the net
// so a deal correctly lowers the cost-per-piece an agent compares against.
function toBuyingOption(raw, isDefault) {
    const code = String(pick(raw, ["UnitOfMeasure", "Code", "UOM"]) ?? "").toUpperCase();
    const retailUnits = num(pick(raw, ["RetailUnits", "UnitsPerCase", "QuantityPerCase", "PackSize"]));
    const regularPrice = num(pick(raw, ["UnitPrice", "Price", "BasePrice"]));
    const netPrice = num(pick(raw, ["NetPrice"]));
    const dealAmount = num(pick(raw, ["DealAmount"])) ?? 0;
    const activeAd = pick(raw, ["ActiveDigitalAd"]) === true;
    // Effective price you pay: net when present, else list.
    const effective = netPrice ?? regularPrice;
    const onDeal = dealAmount > 0 || (activeAd && netPrice !== undefined && regularPrice !== undefined && netPrice < regularPrice);
    const dealSavings = onDeal
        ? (dealAmount > 0 ? dealAmount : round((regularPrice ?? 0) - (effective ?? 0)))
        : undefined;
    const dealSavingsPct = onDeal && regularPrice && regularPrice > 0 && dealSavings !== undefined ? round((dealSavings / regularPrice) * 100, 1) : undefined;
    const suggestedRetail = num(pick(raw, ["SRP", "SuggestedRetailPrice"]));
    const minimumOrderQuantity = num(pick(raw, ["MinimumOrderQuantity", "MinOrderQty"])) ?? 1;
    const orderMultiples = num(pick(raw, ["OrderMultiples", "OrderMultiple"])) ?? 1;
    const pricePerRetailUnit = effective !== undefined && retailUnits && retailUnits > 0 ? round(effective / retailUnits) : undefined;
    return {
        code,
        name: nameForUom(code) ?? code,
        packageDescription: pick(raw, ["PackageDescription", "PackDescription"]),
        retailUnits,
        unitPrice: effective,
        regularPrice,
        netPrice,
        pricePerRetailUnit,
        suggestedRetail,
        marginPct: num(pick(raw, ["MarginPct", "Margin"])),
        onDeal,
        dealSavings: dealSavings && dealSavings > 0 ? dealSavings : undefined,
        dealSavingsPct,
        minimumOrderQuantity: minimumOrderQuantity > 0 ? minimumOrderQuantity : 1,
        orderMultiples: orderMultiples > 0 ? orderMultiples : 1,
        ranking: num(pick(raw, ["UomRanking", "Ranking"])),
        isDefault
    };
}
// The default buying unit is the first UOM Harbor returns (the UI's primary
// sales unit), or an explicit default field when present.
function defaultUomCode(item, options) {
    const explicit = pick(item, ["UnitOfMeasure", "UOM", "DefaultUnitOfMeasure", "SalesUnitOfMeasure"]);
    if (explicit)
        return String(explicit).toUpperCase();
    return options[0]?.code;
}
// All sellable buying options for an item, smallest pack first.
export function buyingOptions(item) {
    const raws = rawUoms(item);
    if (!raws.length)
        return [];
    const defCode = String(pick(item, ["UnitOfMeasure", "UOM", "DefaultUnitOfMeasure", "SalesUnitOfMeasure"]) ?? "").toUpperCase();
    const firstCode = String(pick(raws[0], ["UnitOfMeasure", "Code", "UOM"]) ?? "").toUpperCase();
    const fallbackDefault = defCode || firstCode;
    const options = raws.map((raw) => {
        const code = String(pick(raw, ["UnitOfMeasure", "Code", "UOM"]) ?? "").toUpperCase();
        return toBuyingOption(raw, code === fallbackDefault);
    });
    // Ensure exactly one default even if codes were ambiguous.
    if (!options.some((option) => option.isDefault) && options[0])
        options[0].isDefault = true;
    return options.sort((a, b) => (a.ranking ?? 99) - (b.ranking ?? 99));
}
export function defaultUomOf(item) {
    const options = buyingOptions(item);
    if (options.length) {
        const def = options.find((option) => option.isDefault) ?? options[0];
        return def.code;
    }
    // No UOM array — fall back to a flat default field.
    const code = defaultUomCode(item, []);
    return code || undefined;
}
// The buying option with the lowest cost per retail piece — the unit an agent
// should suggest when the user wants the best value. A live deal often makes a
// larger pack the cheapest per piece.
export function bestValueUom(options) {
    const priced = options.filter((option) => option.pricePerRetailUnit !== undefined);
    if (!priced.length)
        return undefined;
    return priced.reduce((best, option) => option.pricePerRetailUnit < best.pricePerRetailUnit ? option : best);
}
// One-line, agent-readable summary of how the item can be bought.
export function summarizeBuyingOptions(options) {
    if (!options.length)
        return undefined;
    const parts = options.map((option) => {
        const pieces = option.retailUnits ?? 1;
        const pieceLabel = pieces === 1 ? "1 pc" : `${pieces} pc`;
        const price = option.unitPrice !== undefined ? ` @ $${option.unitPrice.toFixed(2)}` : "";
        const per = option.pricePerRetailUnit !== undefined && pieces > 1 ? ` ($${option.pricePerRetailUnit.toFixed(2)}/pc)` : "";
        const deal = option.onDeal ? " [DEAL]" : "";
        return `${option.name} [${option.code}] = ${pieceLabel}${price}${per}${deal}`;
    });
    const def = options.find((option) => option.isDefault);
    const suffix = def ? ` Default: ${def.name} [${def.code}].` : "";
    const best = bestValueUom(options);
    const bestNote = best && !best.isDefault && options.length > 1 ? ` Best value: ${best.name} [${best.code}] at $${best.pricePerRetailUnit.toFixed(2)}/pc.` : "";
    return `Sold as: ${parts.join("; ")}.${suffix}${bestNote}`;
}
// The substitute item Harbor recommends for this item, when one is on file.
// Empty strings and the schema placeholder "string" are treated as absent.
export function substituteOf(item) {
    const id = pick(item, ["SubItemID", "SubItemId", "SubstituteItemId", "SubstituteItemID"]);
    const value = id === undefined || id === null ? "" : String(id).trim();
    if (!value || value.toLowerCase() === "string")
        return undefined;
    const descRaw = pick(item, ["SubItemDescription", "SubstituteItemDescription"]);
    const description = descRaw === undefined || descRaw === null ? undefined : String(descRaw).trim() || undefined;
    return { itemNumber: value, description: description && description.toLowerCase() !== "string" ? description : undefined };
}
// The customer's par level for an item, if one is set. Par is stored per UOM;
// we prefer the default buying unit, then fall back to any UOM that carries a
// non-zero par. Returns the par quantity together with the unit it applies to.
export function parLevelOf(item) {
    const options = buyingOptions(item);
    if (!options.length)
        return undefined;
    const raws = rawUoms(item);
    const parByCode = new Map();
    for (const raw of raws) {
        const code = String(pick(raw, ["UnitOfMeasure", "Code", "UOM"]) ?? "").toUpperCase();
        const par = num(pick(raw, ["ParLevel", "Par"]));
        if (code && par && par > 0)
            parByCode.set(code, par);
    }
    if (!parByCode.size)
        return undefined;
    const preferred = options.find((option) => option.isDefault && parByCode.has(option.code))
        ?? options.find((option) => parByCode.has(option.code));
    if (!preferred)
        return undefined;
    return { parLevel: parByCode.get(preferred.code), option: preferred };
}
// Smallest orderable quantity that meets/exceeds a target, honoring the unit's
// minimum order quantity and order multiples.
export function quantityToReach(option, target) {
    const min = option.minimumOrderQuantity || 1;
    const mult = option.orderMultiples || 1;
    let qty = Math.max(min, Math.ceil(target));
    if (mult > 1 && qty % mult !== 0)
        qty = Math.ceil(qty / mult) * mult;
    return qty;
}
// Normalized availability for an item, from the assorted Harbor stock flags.
export function availabilityOf(item) {
    const available = pick(item, ["Available", "IsAvailable"]);
    const inStockFlag = pick(item, ["InStock"]);
    const tempOut = pick(item, ["TempOutOfStock"]);
    const status = pick(item, ["ItemStatus", "Status"]);
    const statusStr = status === undefined || status === null ? undefined : String(status);
    const discontinued = statusStr ? /discontinued|availablesoon/i.test(statusStr) : false;
    const inStock = available !== false && inStockFlag !== false && tempOut !== true && !discontinued;
    return {
        inStock,
        status: statusStr,
        tempOutOfStock: tempOut === true ? true : undefined
    };
}
// Compact buying-option view for list/search payloads where the full per-UOM
// detail would be noise.
export function buyingOptionsBrief(item) {
    const options = buyingOptions(item);
    if (!options.length)
        return undefined;
    const best = bestValueUom(options);
    return {
        defaultUom: defaultUomOf(item),
        bestValueUom: best?.code,
        hasDeal: options.some((option) => option.onDeal),
        options: options.map((option) => ({
            code: option.code,
            name: option.name,
            retailUnits: option.retailUnits,
            unitPrice: option.unitPrice,
            onDeal: option.onDeal || undefined,
            isDefault: option.isDefault
        })),
        summary: summarizeBuyingOptions(options)
    };
}
// Resolve an agent's requested unit ("CS", "case", "each", undefined…) onto a
// concrete buying option for this item. Falls back to the item default when no
// unit is requested. Returns the list of valid options when it cannot match.
export function resolveUom(item, requested) {
    return resolveFromOptions(buyingOptions(item), requested);
}
// Same resolution against an already-normalized option list (e.g. the
// buyingOptions carried on a validation result), avoiding a re-parse.
export function resolveFromOptions(options, requested) {
    const available = options.map((option) => ({ code: option.code, name: option.name }));
    if (!options.length) {
        // No structured UOMs — accept whatever was requested as a raw code.
        const code = requested === undefined ? undefined : String(requested).toUpperCase();
        return {
            ok: true,
            code,
            message: code ? `Using UOM '${code}' (item has no structured UOM list).` : "No UOM resolved; Harbor will apply the item default.",
            available
        };
    }
    if (requested === undefined || requested === null || String(requested).trim() === "") {
        const def = options.find((option) => option.isDefault) ?? options[0];
        return { ok: true, code: def.code, option: def, message: `Defaulted to ${def.name} [${def.code}].`, available };
    }
    const want = String(requested).trim();
    const wantUpper = want.toUpperCase();
    const wantLower = want.toLowerCase();
    // 1. Exact code on the item.
    let match = options.find((option) => option.code === wantUpper);
    // 2. Item's own UOM name (e.g. "Case", "Sales Pack").
    if (!match)
        match = options.find((option) => option.name.toLowerCase() === wantLower);
    // 3. Universal alias word → canonical code present on the item.
    if (!match) {
        const aliased = UOM_ALIASES[wantLower];
        if (aliased)
            match = options.find((option) => option.code === aliased);
    }
    // 4. A bare number meaning "the pack of N" (e.g. "24" → the 24-count UOM).
    if (!match && /^\d+$/.test(want)) {
        match = options.find((option) => option.retailUnits === Number(want));
    }
    if (match) {
        return { ok: true, code: match.code, option: match, message: `Resolved '${want}' to ${match.name} [${match.code}].`, available };
    }
    return {
        ok: false,
        message: `Unit '${want}' is not available for this item. Choose one of: ${available.map((option) => `${option.name} [${option.code}]`).join(", ")}.`,
        available
    };
}
// Validate a requested quantity against a buying option's ordering rules and
// report what the order actually means in retail pieces and dollars.
export function checkQuantity(option, quantity) {
    if (!option) {
        return { ok: quantity > 0, quantity, message: quantity > 0 ? "Quantity accepted." : "Quantity must be positive." };
    }
    const min = option.minimumOrderQuantity || 1;
    const mult = option.orderMultiples || 1;
    const totalRetailUnits = option.retailUnits ? quantity * option.retailUnits : undefined;
    const extendedPrice = option.unitPrice !== undefined ? round(option.unitPrice * quantity) : undefined;
    if (quantity < min) {
        const suggestion = Math.max(min, Math.ceil(quantity / mult) * mult);
        return {
            ok: false,
            quantity,
            totalRetailUnits,
            extendedPrice,
            suggestion,
            message: `Minimum order for ${option.name} [${option.code}] is ${min}. Requested ${quantity}; suggest ${suggestion}.`
        };
    }
    if (mult > 1 && quantity % mult !== 0) {
        const suggestion = Math.max(min, Math.round(quantity / mult) * mult) || mult;
        return {
            ok: false,
            quantity,
            totalRetailUnits,
            extendedPrice,
            suggestion,
            message: `${option.name} [${option.code}] must be ordered in multiples of ${mult}. Requested ${quantity}; suggest ${suggestion}.`
        };
    }
    const piecesNote = totalRetailUnits !== undefined ? ` = ${totalRetailUnits} retail piece${totalRetailUnits === 1 ? "" : "s"}` : "";
    const priceNote = extendedPrice !== undefined ? ` (~$${extendedPrice.toFixed(2)})` : "";
    return {
        ok: true,
        quantity,
        totalRetailUnits,
        extendedPrice,
        message: `${quantity} × ${option.name} [${option.code}]${piecesNote}${priceNote}.`
    };
}
//# sourceMappingURL=uom.js.map