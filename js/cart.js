// ==========================================================================
// GOODSBARNX — cart.js
// PROCUREMENT BASKET & CONSOLIDATED RFQ CONSOLE
//
// V1.8.2.9 — PROCUREMENT INTENT ENGINE
//
// ARCHITECTURE:
//   app.js owns the global cart array.
//   cart.js owns basket logic, persistence and rendering.
//   storefront.js retains its existing addToCart() signature.
//
// PHASE 1 BOUNDARY:
//   - No database mutations.
//   - No order creation.
//   - No RFQ submission.
//   - No stock reservation.
//   - No WhatsApp/contact basket destruction.
//
// STORAGE:
//   goodsbarnx_procurement_basket:v1:guest
//   goodsbarnx_procurement_basket:v1:account:<auth_uid>
//
// LEGACY:
//   Unscoped goodsbarnx_cart is archived as unassigned.
//   It is never automatically attributed to an account.
//
// COMMERCIAL IDENTITY:
//   product_id
//   distributor_id
//   principal_id
//   principal_type
//   unit
//   currency
//   price_basis
//   terms_reference
//
// SECURITY AND EVIDENCE:
//   - Account and guest scopes are isolated.
//   - Unknown price evidence stays unverified.
//   - Stock intelligence is not inventory confirmation.
//   - Historical relationship status is not current proof.
//   - Local hashes are integrity checks, not security controls.
//
// IMPORTANT:
//   app.js is the sole owner of `cart`.
//   This file must not declare another `cart` variable.
// ==========================================================================


// ==========================================================================
// 1. CONSTANTS
// ==========================================================================

const CART_SCHEMA_VERSION = 1;

const CART_STORAGE_PREFIX =
  "goodsbarnx_procurement_basket:v1:";

const CART_LEGACY_KEY =
  "goodsbarnx_cart";

const CART_LEGACY_HASH_KEY =
  "goodsbarnx_cart:hash";

const CART_STALE_AFTER_MS =
  5 * 60 * 1000;

const CART_UNAVAILABLE_AFTER_MS =
  30 * 60 * 1000;

const CART_QUARANTINE_PREFIX =
  "goodsbarnx_basket_quarantine:";

const CART_LEGACY_ARCHIVE_PREFIX =
  "goodsbarnx_legacy_cart_unassigned:";


// ==========================================================================
// 2. ACTIVE STATE
// ==========================================================================

let cartActiveScope = null;

let cartRestoreGeneration = 0;

let cartIsRestoring = false;

let cartMutationVersion = 0;


// ==========================================================================
// 3. APP.JS CART BRIDGE
// ==========================================================================

function cartGet() {

  if (
    typeof window.goodsbarnxGetCart === "function"
  ) {

    const value =
      window.goodsbarnxGetCart();

    return Array.isArray(value) ? value : [];

  }

  return [];

}


function cartSet(nextCart) {

  if (!Array.isArray(nextCart)) {

    console.error(
      "[GoodsbarnX/cart] Invalid basket state rejected."
    );

    return false;

  }

  if (
    typeof window.goodsbarnxSetCart !== "function"
  ) {

    console.error(
      "[GoodsbarnX/cart] app.js cart setter unavailable."
    );

    return false;

  }

  return window.goodsbarnxSetCart(nextCart);

}


// ==========================================================================
// 4. IDENTITY AND STORAGE SCOPE
// ==========================================================================

function cartGetScope(user) {

  if (
    user &&
    typeof user.id === "string" &&
    user.id.trim()
  ) {

    return "account:" + user.id.trim();

  }

  return "guest";

}


function cartGetStorageKey(scope) {

  return CART_STORAGE_PREFIX + scope;

}


function cartGetHashKey(scope) {

  return cartGetStorageKey(scope) + ":hash";

}


// ==========================================================================
// 5. HASHING
//
// FNV-1a style non-cryptographic integrity fingerprint.
//
// This detects accidental corruption.
// It is NOT an authentication or security mechanism.
// ==========================================================================

function cartHash(value) {

  const input = String(value || "");

  let hash = 0x811c9dc5;

  for (let i = 0; i < input.length; i++) {

    hash ^= input.charCodeAt(i);

    hash = Math.imul(hash, 0x01000193);

  }

  return (hash >>> 0).toString(16);

}


// ==========================================================================
// 6. SAFE HELPERS
// ==========================================================================

function cartNow() {

  return new Date().toISOString();

}


function cartNumber(value, fallback) {

  const number = Number(value);

  return isFinite(number)
    ? number
    : fallback;

}


function cartString(value, fallback) {

  if (value === null || value === undefined) {
    return fallback || "";
  }

  return String(value);

}


function cartCreateId() {

  if (
    window.crypto &&
    typeof window.crypto.randomUUID === "function"
  ) {

    return window.crypto.randomUUID();

  }

  return (
    "gbx-" +
    Date.now().toString(36) +
    "-" +
    Math.random().toString(36).slice(2, 12)
  );

}


// ==========================================================================
// 7. PRICE BASIS NORMALISATION
// ==========================================================================

function normalizeCartBasis(value) {

  const basis = String(value || "")
    .trim()
    .toLowerCase();

  if (
    basis === "public" ||
    basis === "relationship_discount" ||
    basis === "negotiated" ||
    basis === "negotiable"
  ) {

    return basis;

  }

  if (
    basis === "your_negotiated_price" ||
    basis.indexOf("negotiated") === 0
  ) {

    return "negotiated";

  }

  if (
    basis.indexOf("relationship_discount") === 0
  ) {

    return "relationship_discount";

  }

  return null;

}


function cartBasisLabel(basis) {

  switch (normalizeCartBasis(basis)) {

    case "public":
      return "Public price";

    case "relationship_discount":
      return "Relationship pricing";

    case "negotiated":
      return "Negotiated terms";

    case "negotiable":
      return "Price to be confirmed";

    default:
      return "Pricing unverified";

  }

}


// ==========================================================================
// 8. PRICE VERIFICATION
//
// A locally stored status or timestamp is not proof of verification.
//
// Phase 1 has no trusted server verification pathway.
// Therefore ordinary catalogue prices remain unverified.
//
// Future verification must be established by an authorised
// server-side commercial verification pathway.
// ==========================================================================

function cartGetPriceVerification(item) {

  const snap =
    item && item.price_snapshot;

  if (!snap) {
    return "unverified";
  }

  const value = Number(snap.value);

  if (
    !isFinite(value) ||
    value < 0
  ) {

    return "unverified";

  }

  const basis =
    normalizeCartBasis(snap.basis);

  if (
    basis === "negotiable" &&
    value === 0
  ) {

    return "negotiable";

  }

  const captured =
    new Date(snap.capturedAt || "").getTime();

  if (!isFinite(captured)) {
    return "unverified";
  }

  const age =
    Date.now() - captured;

  if (age < 0) {
    return "unverified";
  }

  if (age > CART_UNAVAILABLE_AFTER_MS) {
    return "verification_unavailable";
  }

  if (age > CART_STALE_AFTER_MS) {
    return "unverified";
  }

  // No trusted server verification exists in Phase 1.
  return "unverified";

}


// ==========================================================================
// 9. STOCK EVIDENCE
//
// These categories describe evidence type.
// They do not automatically establish sellable stock.
// ==========================================================================

function cartNormalizeStockEvidence(value) {

  const evidence = String(value || "")
    .trim()
    .toLowerCase();

  const allowed = [

    "catalogue_declaration",

    "stock_intelligence_signal",

    "distributor_confirmed",

    "verified_available_quantity",

    "unknown"

  ];

  return allowed.indexOf(evidence) !== -1
    ? evidence
    : "unknown";

}


function cartStockEvidenceLabel(value) {

  switch (cartNormalizeStockEvidence(value)) {

    case "catalogue_declaration":
      return "Catalogue declaration";

    case "stock_intelligence_signal":
      return "Stock intelligence signal";

    case "distributor_confirmed":
      return "Distributor confirmation recorded";

    case "verified_available_quantity":
      return "Verified quantity evidence recorded";

    default:
      return "Stock evidence unknown";

  }

}


function cartHasTrustedStockEvidence(item) {

  // Phase 1 has no trusted server-side stock confirmation.
  // Client-provided labels cannot establish confirmed availability.

  return false;

}


// ==========================================================================
// 10. LINE COMMERCIAL IDENTITY
//
// Two lines merge only when their complete commercial identity matches.
// ==========================================================================

function cartCommercialIdentity(item) {

  const snap =
    item.price_snapshot || {};

  return JSON.stringify({

    product_id:
      String(item.productId || ""),

    distributor_id:
      String(item.distributorId || ""),

    principal_id:
      String(item.principal_id || ""),

    principal_type:
      String(item.principal_type || ""),

    unit:
      String(item.unit || ""),

    currency:
      String(item.currency || ""),

    price_basis:
      normalizeCartBasis(snap.basis),

    terms_reference:
      String(snap.termsRef || "")

  });

}


function cartFindMatchingLine(item) {

  const identity =
    cartCommercialIdentity(item);

  return cartGet().find(function (existing) {

    return (
      cartCommercialIdentity(existing) === identity
    );

  });

}


// ==========================================================================
// 11. LINE NORMALISATION
// ==========================================================================

function cartNormalizeLine(item) {

  if (
    !item ||
    typeof item !== "object"
  ) {

    return null;

  }

  const productId = String(

    item.productId ||
    item.product_id ||
    ""

  ).trim();

  if (!productId) {
    return null;
  }


  const distributorId = String(

    item.distributorId ||
    item.distributor_id ||
    ""

  ).trim();


  const quantity = Number(

    item.qty != null
      ? item.qty
      : item.quantity

  );


  const moq = Number(item.moq);


  const rawSnapshot =
    item.price_snapshot || {};


  const basis =
    normalizeCartBasis(rawSnapshot.basis);


  const price =
    Number(rawSnapshot.value);


  const validPrice =
    isFinite(price) && price >= 0;


  const capturedAt =
    rawSnapshot.capturedAt || null;


  const normalized = {

    line_id:

      item.line_id ||
      item.lineId ||
      cartCreateId(),


    productId:
      productId,


    distributorId:
      distributorId || null,


    name:
      String(item.name || "Product"),


    sku:
      item.sku || null,


    brand:
      item.brand || null,


    image_url:
      item.image_url || null,


    distributorName:
      item.distributorName ||
      "Distributor",


    principal_id:
      item.principal_id || null,


    principal_type:
      item.principal_type || null,


    qty:

      isFinite(quantity) && quantity > 0
        ? Math.floor(quantity)
        : 1,


    moq:

      isFinite(moq) && moq > 0
        ? Math.floor(moq)
        : 1,


    unit:
      item.unit || null,


    currency:
      item.currency || "NGN",


    price_snapshot: {

      value:
        validPrice ? price : null,

      basis:
        basis,

      termsRef:
        rawSnapshot.termsRef || null,

      capturedAt:
        capturedAt,

      verificationStatus:
        "unverified",

      verificationSource:
        null

    },


    price_verification_status:
      "unverified",


    stock_evidence:
      cartNormalizeStockEvidence(
        item.stock_evidence
      ),


    stock_snapshot:
      item.stock_snapshot || null,


    relationship_status_at_add:
      item.relationship_status_at_add || "unknown",


    created_at:
      item.created_at || cartNow(),


    updated_at:
      item.updated_at || cartNow()

  };


  return normalized;

}


// ==========================================================================
// 12. LEGACY BASKET ARCHIVING
//
// Old unscoped basket data cannot safely be assigned to a user.
//
// Archive first.
// Remove original keys only after archive succeeds.
// ==========================================================================

function cartArchiveLegacy() {

  try {

    const raw =
      localStorage.getItem(CART_LEGACY_KEY);

    const oldHash =
      localStorage.getItem(CART_LEGACY_HASH_KEY);


    if (!raw) {

      if (oldHash) {
        localStorage.removeItem(
          CART_LEGACY_HASH_KEY
        );
      }

      return true;

    }


    const archiveKey =
      CART_LEGACY_ARCHIVE_PREFIX +
      cartHash(raw);


    if (!localStorage.getItem(archiveKey)) {

      const archive = {

        status:
          "unassigned_legacy",

        reason:
          "Legacy basket ownership cannot be established.",

        archivedAt:
          cartNow(),

        payload:
          raw,

        legacyHash:
          oldHash

      };


      localStorage.setItem(
        archiveKey,
        JSON.stringify(archive)
      );

    }


    // Only remove source after archive is confirmed present.

    if (!localStorage.getItem(archiveKey)) {
      return false;
    }


    localStorage.removeItem(CART_LEGACY_KEY);

    localStorage.removeItem(CART_LEGACY_HASH_KEY);


    console.warn(
      "[GoodsbarnX/cart] Legacy basket archived as unassigned."
    );


    return true;


  } catch (error) {

    console.error(
      "[GoodsbarnX/cart] Legacy archive failed:",
      error
    );

    return false;

  }

}


// ==========================================================================
// 13. QUARANTINE
//
// Integrity failures are preserved.
// They are never silently deleted.
// ==========================================================================

function cartQuarantine(scope, raw, reason) {

  try {

    const payload =
      String(raw || "");

    const key =
      CART_QUARANTINE_PREFIX +
      cartHash(scope + ":" + payload);


    if (!localStorage.getItem(key)) {

      localStorage.setItem(
        key,
        JSON.stringify({

          scope:
            scope,

          reason:
            reason,

          quarantinedAt:
            cartNow(),

          payload:
            payload

        })
      );

    }


    console.warn(
      "[GoodsbarnX/cart] Basket quarantined:",
      reason
    );


    return true;


  } catch (error) {

    console.error(
      "[GoodsbarnX/cart] Quarantine failed:",
      error
    );

    return false;

  }

}


// ==========================================================================
// 14. PERSISTENCE
// ==========================================================================

function cartPersist() {

  if (cartIsRestoring) {
    return false;
  }


  if (!cartActiveScope) {

    console.warn(
      "[GoodsbarnX/cart] Persistence refused: no active scope."
    );

    return false;

  }


  try {

    const lines =
      cartGet();


    const payload = JSON.stringify({

      schema_version:
        CART_SCHEMA_VERSION,

      scope:
        cartActiveScope,

      updated_at:
        cartNow(),

      items:
        lines

    });


    const storageKey =
      cartGetStorageKey(cartActiveScope);

    const hashKey =
      cartGetHashKey(cartActiveScope);


    localStorage.setItem(
      storageKey,
      payload
    );


    localStorage.setItem(
      hashKey,
      cartHash(payload)
    );


    cartMutationVersion++;


    return true;


  } catch (error) {

    console.error(
      "[GoodsbarnX/cart] Persistence failed:",
      error
    );

    return false;

  }

}


// ==========================================================================
// 15. RESTORATION
//
// app.js calls this after authentication resolution.
//
// Restoration sequence:
//   1. Invalidate previous restoration.
//   2. Clear previous in-memory basket.
//   3. Archive unscoped legacy basket.
//   4. Read requested scope.
//   5. Validate integrity and schema.
//   6. Restore only the latest requested scope.
//   7. Persist normalized state after restoration.
//
// Account identity is auth UID only.
// Principal identity is not inferred.
// ==========================================================================

async function cartRestore(user) {

  const generation =
    ++cartRestoreGeneration;

  const requestedScope =
    cartGetScope(user);


  // Prevent previous account data from remaining active.

  cartActiveScope = null;

  cartSet([]);

  cartIsRestoring = true;


  try {

    cartArchiveLegacy();


    const storageKey =
      cartGetStorageKey(requestedScope);

    const hashKey =
      cartGetHashKey(requestedScope);


    const raw =
      localStorage.getItem(storageKey);

    const storedHash =
      localStorage.getItem(hashKey);


    let restored = [];


    if (raw) {

      let valid = true;

      let reason = "";


      if (!storedHash) {

        valid = false;

        reason = "missing_integrity_hash";


      } else if (
        cartHash(raw) !== storedHash
      ) {

        valid = false;

        reason = "integrity_hash_mismatch";

      }


      if (valid) {

        try {

          const parsed =
            JSON.parse(raw);


          if (
            !parsed ||
            parsed.schema_version !== CART_SCHEMA_VERSION ||
            parsed.scope !== requestedScope ||
            !Array.isArray(parsed.items)
          ) {

            valid = false;

            reason = "invalid_scope_or_payload";


          } else {

            restored = parsed.items

              .map(cartNormalizeLine)

              .filter(Boolean);

          }


        } catch (error) {

          valid = false;

          reason = "invalid_json";

        }

      }


      if (!valid) {

        cartQuarantine(
          requestedScope,
          raw,
          reason
        );

      }

    }


    // Ignore an obsolete restoration.

    if (
      generation !== cartRestoreGeneration
    ) {

      return false;

    }


    cartActiveScope =
      requestedScope;


    cartSet(restored);


    console.log(
      "[GoodsbarnX/cart] Restored:",
      requestedScope,
      restored.length,
      "lines"
    );


    return true;


  } catch (error) {

    console.error(
      "[GoodsbarnX/cart] Restoration failed:",
      error
    );

    return false;


  } finally {

    // Only the newest restoration can activate persistence.

    if (
      generation === cartRestoreGeneration
    ) {

      cartIsRestoring = false;


      if (
        cartActiveScope === requestedScope
      ) {

        // Rewrites normalized state and creates an empty
        // scoped record when no previous basket existed.

        cartPersist();

      }


      updateCartBadge();

    }

  }

}


// ==========================================================================
// 16. ADD TO PROCUREMENT BASKET
//
// Backward-compatible storefront API:
//
// addToCart(
//   productId,
//   name,
//   price,
//   distributorId,
//   distributorName,
//   qty,
//   opts
// )
//
// This records procurement intent only.
// ==========================================================================

function addToCart(
  productId,
  name,
  price,
  distributorId,
  distributorName,
  qty,
  opts
) {

  const options =
    opts || {};


  if (!cartActiveScope) {

    console.warn(
      "[GoodsbarnX/cart] Add refused: basket scope unavailable."
    );

    return {

      ok: false,

      reason: "basket_scope_unavailable"

    };

  }


  const product =
    String(productId || "").trim();


  if (!product) {

    return {

      ok: false,

      reason: "invalid_product"

    };

  }


  let quantity =
    Math.floor(Number(qty));


  if (
    !isFinite(quantity) ||
    quantity < 1
  ) {

    quantity = 1;

  }


  const moq =
    Math.max(
      1,
      Math.floor(Number(options.moq) || 1)
    );


  if (quantity < moq) {
    quantity = moq;
  }


  const basis =
    normalizeCartBasis(options.price_basis);


  const numericPrice =
    Number(price);


  const validPrice =
    isFinite(numericPrice) &&
    numericPrice >= 0;


  const snapshot = {

    value:
      validPrice ? numericPrice : null,

    basis:
      basis,

    termsRef:
      options.termsRef ||
      options.terms_reference ||
      null,

    capturedAt:
      options.price_captured_at ||
      options.price_timestamp ||
      null,

    verificationStatus:
      "unverified",

    verificationSource:
      null

  };


  const line = {

    line_id:
      cartCreateId(),


    productId:
      product,


    distributorId:
      distributorId || null,


    name:
      String(name || "Product"),


    sku:
      options.sku || null,


    brand:
      options.brand || null,


    image_url:
      options.image_url || null,


    distributorName:
      distributorName || "Distributor",


    principal_id:
      options.principal_id || null,


    principal_type:
      options.principal_type || null,


    qty:
      quantity,


    moq:
      moq,


    unit:
      options.unit || null,


    currency:
      options.currency || "NGN",


    price_snapshot:
      snapshot,


    price_verification_status:
      "unverified",


    stock_evidence:
      cartNormalizeStockEvidence(
        options.stock_evidence
      ),


    stock_snapshot:
      options.stock_snapshot || null,


    relationship_status_at_add:
      options.relationship_status_at_add || "unknown",


    created_at:
      cartNow(),


    updated_at:
      cartNow()

  };


  const existing =
    cartFindMatchingLine(line);


  if (existing) {

    existing.qty += quantity;

    existing.updated_at =
      cartNow();


    // Refresh descriptive data without silently changing
    // commercial terms or verified price evidence.

    existing.name =
      line.name;

    existing.sku =
      line.sku || existing.sku;

    existing.brand =
      line.brand || existing.brand;

    existing.image_url =
      line.image_url || existing.image_url;

    existing.distributorName =
      line.distributorName;

  } else {

    cartGet().push(line);

  }


  const persisted =
    cartPersist();


  updateCartBadge();


  try {

    document.dispatchEvent(
      new CustomEvent(
        "goodsbarnx:cart-added",
        {

          detail: {

            productId:
              product,

            line_id:
              existing
                ? existing.line_id
                : line.line_id,

            name:
              line.name,

            quantity:
              quantity

          }

        }
      )
    );

  } catch (error) {}


  return {

    ok: true,

    persisted: persisted,

    line_id:
      existing
        ? existing.line_id
        : line.line_id,

    merged:
      !!existing

  };

}


// ==========================================================================
// 17. LINE LOOKUP
// ==========================================================================

function cartFindLine(lineId) {

  return cartGet().find(function (item) {

    return (
      String(item.line_id) ===
      String(lineId)
    );

  }) || null;

}


// ==========================================================================
// 18. QUANTITY UPDATE
//
// Mutations are line_id based.
// Product-ID bulk mutation is not supported.
// ==========================================================================

function setCartQty(lineId, quantity) {

  const item =
    cartFindLine(lineId);


  if (!item) {

    return {

      ok: false,

      reason: "line_not_found"

    };

  }


  let q =
    Math.floor(Number(quantity));


  if (
    !isFinite(q) ||
    q <= 0
  ) {

    return removeFromCart(lineId);

  }


  const moq =
    Math.max(
      1,
      Number(item.moq) || 1
    );


  q = Math.max(q, moq);


  item.qty = q;

  item.updated_at =
    cartNow();


  const persisted =
    cartPersist();


  updateCartBadge();

  renderCart();


  return {

    ok: true,

    persisted: persisted,

    line_id: lineId,

    quantity: q

  };

}


// ==========================================================================
// 19. REMOVE LINE
// ==========================================================================

function removeFromCart(lineId) {

  const lines =
    cartGet();


  const index =
    lines.findIndex(function (item) {

      return (
        String(item.line_id) ===
        String(lineId)
      );

    });


  if (index === -1) {

    return {

      ok: false,

      reason: "line_not_found"

    };

  }


  lines.splice(index, 1);


  const persisted =
    cartPersist();


  updateCartBadge();

  renderCart();


  return {

    ok: true,

    persisted: persisted,

    line_id: lineId

  };

}


// ==========================================================================
// 20. CLEAR BASKET
// ==========================================================================

function clearCart() {

  if (!cartActiveScope) {

    return {

      ok: false,

      reason: "basket_scope_unavailable"

    };

  }


  cartSet([]);


  const persisted =
    cartPersist();


  updateCartBadge();

  renderCart();


  return {

    ok: true,

    persisted: persisted

  };

}


// ==========================================================================
// 21. CLEAR DISTRIBUTOR GROUP
// ==========================================================================

function clearCartGroup(distributorId) {

  if (!cartActiveScope) {

    return {

      ok: false,

      reason: "basket_scope_unavailable"

    };

  }


  const target =
    String(distributorId || "");


  const remaining =
    cartGet().filter(function (item) {

      return (
        String(item.distributorId || "") !==
        target
      );

    });


  cartSet(remaining);


  const persisted =
    cartPersist();


  updateCartBadge();

  renderCart();


  return {

    ok: true,

    persisted: persisted

  };

}


// ==========================================================================
// 22. BASKET COUNTS
// ==========================================================================

function cartTotalUnits() {

  return cartGet().reduce(function (sum, item) {

    const quantity =
      Number(item.qty);


    return sum + (

      isFinite(quantity) && quantity > 0
        ? quantity
        : 0

    );

  }, 0);

}


function cartTotalLines() {

  return cartGet().length;

}


// ==========================================================================
// 23. BADGE
// ==========================================================================

function updateCartBadge() {

  const badge =
    document.getElementById("cart-badge");


  if (!badge) return;


  const units =
    cartTotalUnits();


  badge.textContent =
    units > 99 ? "99+" : String(units);


  badge.style.display =
    units > 0 ? "block" : "none";

}


// ==========================================================================
// 24. STOCK INTELLIGENCE CONTEXT
//
// No distributor-specific intelligence rows = UNKNOWN.
//
// Intelligence signals do not establish confirmed inventory.
// ==========================================================================

function getCartEngineContext(distributorId) {

  const snapshot =
    window.goodsbarnxLastReplenishmentSnapshot || null;


  if (
    !snapshot ||
    !Array.isArray(snapshot.rows)
  ) {

    return {

      source: "unavailable",

      stockState: "unknown",

      worstUrgency: "UNKNOWN",

      freshnessMs: null,

      updatedAt: null,

      rowCount: 0

    };

  }


  const rows =
    snapshot.rows.filter(function (row) {

      return (

        String(row.distributor_id) ===
        String(distributorId)

      );

    });


  const updatedAt =
    snapshot.generatedAt || null;


  const captured =
    updatedAt
      ? new Date(updatedAt).getTime()
      : NaN;


  const freshnessMs =
    isFinite(captured)
      ? Date.now() - captured
      : null;


  let source = "engine";


  if (
    freshnessMs === null ||
    freshnessMs < 0 ||
    freshnessMs > CART_UNAVAILABLE_AFTER_MS
  ) {

    source = "unavailable";

  } else if (
    freshnessMs > CART_STALE_AFTER_MS
  ) {

    source = "stale";

  }


  if (!rows.length) {

    return {

      source: source,

      stockState: "unknown",

      worstUrgency: "UNKNOWN",

      freshnessMs: freshnessMs,

      updatedAt: updatedAt,

      rowCount: 0

    };

  }


  const rank = {

    HIGH: 3,

    MODERATE: 2,

    LOW: 1,

    UNKNOWN: 0

  };


  let worst = "UNKNOWN";


  rows.forEach(function (row) {

    const urgency =
      String(row.urgency || "UNKNOWN")
        .toUpperCase();


    if (
      Object.prototype.hasOwnProperty.call(
        rank,
        urgency
      ) &&
      rank[urgency] > rank[worst]
    ) {

      worst = urgency;

    }

  });


  let stockState = "unknown";


  if (worst === "HIGH") {
    stockState = "depleting";
  }


  return {

    source: source,

    stockState: stockState,

    worstUrgency: worst,

    freshnessMs: freshnessMs,

    updatedAt: updatedAt,

    rowCount: rows.length

  };

}


// ==========================================================================
// 25. MOQ READINESS
// ==========================================================================

function guardMoqSatisfied(item) {

  const quantity =
    Number(item.qty) || 0;


  const moq =
    Number(item.moq) || 1;


  if (quantity < moq) {

    return {

      ok: false,

      reasons: [

        "moq_not_met:" +
        item.name +
        ":need " +
        moq +
        ", have " +
        quantity

      ]

    };

  }


  return {

    ok: true,

    reasons: []

  };

}


// ==========================================================================
// 26. PRICE READINESS
// ==========================================================================

function guardPriceSnapshotFresh(item) {

  const status =
    cartGetPriceVerification(item);


  if (
    status === "verified_public" ||
    status === "verified_relationship" ||
    status === "verified_negotiated"
  ) {

    return {

      ok: true,

      reasons: []

    };

  }


  return {

    ok: false,

    reasons: [

      "price_verification_required:" +
      item.name +
      ":" +
      status

    ]

  };

}


// ==========================================================================
// 27. RELATIONSHIP READINESS
//
// Historical status captured when a line was added is not proof
// of a current active trade relationship.
//
// Phase 1 has no trusted live relationship verification here.
// ==========================================================================

function guardRelationshipActive(group) {

  return {

    ok: false,

    reasons: [

      "relationship_action_required:" +
      group.distributorName

    ]

  };

}


// ==========================================================================
// 28. STOCK READINESS
// ==========================================================================

function guardStockConfirmed(group) {

  const confirmed =
    group.items.every(
      cartHasTrustedStockEvidence
    );


  if (confirmed) {

    return {

      ok: true,

      reasons: []

    };

  }


  return {

    ok: false,

    reasons: [

      "stock_confirmation_required:" +
      group.distributorName

    ]

  };

}


// ==========================================================================
// 29. GROUPING
//
// Distributor grouping does not merge commercial lines.
//
// Subtotals are separated by currency.
// ==========================================================================

function getCartGroups() {

  const groups =
    Object.create(null);


  cartGet().forEach(function (item) {

    const key =
      item.distributorId ||
      "__unassigned__";


    if (!groups[key]) {

      groups[key] = {

        distributorId:
          item.distributorId || null,

        distributorName:
          item.distributorName ||
          "Unassigned distributor",

        items: [],

        subtotalByCurrency:
          Object.create(null),

        readiness:
          "needs_review",

        readiness_reasons: [],

        engineContext:
          null

      };

    }


    const group =
      groups[key];


    group.items.push(item);


    const currency =
      String(item.currency || "NGN");


    if (!group.subtotalByCurrency[currency]) {

      group.subtotalByCurrency[currency] = {

        amount: 0,

        lines: 0

      };

    }


    const price =
      Number(
        item.price_snapshot &&
        item.price_snapshot.value
      );


    const quantity =
      Number(item.qty) || 0;


    if (
      isFinite(price) &&
      price >= 0
    ) {

      group.subtotalByCurrency[currency].amount +=
        price * quantity;

      group.subtotalByCurrency[currency].lines++;

    }

  });


  return Object.keys(groups).map(function (key) {

    const group =
      groups[key];


    group.engineContext =
      getCartEngineContext(group.distributorId);


    const reasons = [];

    let blocked = false;

    let review = false;


    // MOQ assessment.

    group.items.forEach(function (item) {

      const moq =
        guardMoqSatisfied(item);


      if (!moq.ok) {

        blocked = true;

        reasons.push.apply(
          reasons,
          moq.reasons
        );

      }

    });


    // Commercial verification.

    group.items.forEach(function (item) {

      const price =
        guardPriceSnapshotFresh(item);


      if (!price.ok) {

        review = true;

        reasons.push.apply(
          reasons,
          price.reasons
        );

      }

    });


    // Current relationship verification.

    const relationship =
      guardRelationshipActive(group);


    if (!relationship.ok) {

      review = true;

      reasons.push.apply(
        reasons,
        relationship.reasons
      );

    }


    // Current stock verification.

    const stock =
      guardStockConfirmed(group);


    if (!stock.ok) {

      review = true;

      reasons.push.apply(
        reasons,
        stock.reasons
      );

    }


    // Intelligence freshness is separately disclosed.

    if (
      group.engineContext.source !== "engine"
    ) {

      review = true;

      reasons.push(
        "stock_intelligence_unavailable:" +
        group.distributorName
      );

    }


    group.readiness =
      blocked
        ? "blocked"
        : review
          ? "needs_review"
          : "ready";


    group.readiness_reasons =
      Array.from(new Set(reasons));


    return group;

  });

}


// ==========================================================================
// 30. READINESS LABELS
//
// These labels describe preparation state.
// They do not claim RFQ submission or distributor acceptance.
// ==========================================================================

function cartReadinessLabel(group) {

  if (group.readiness === "blocked") {
    return "BLOCKED";
  }


  const reasons =
    group.readiness_reasons || [];


  if (
    reasons.some(function (reason) {
      return reason.indexOf("relationship_") === 0;
    })
  ) {

    return "RELATIONSHIP ACTION REQUIRED";

  }


  if (
    reasons.some(function (reason) {
      return (
        reason.indexOf("stock_") === 0
      );
    })
  ) {

    return "STOCK CONFIRMATION REQUIRED";

  }


  if (
    reasons.some(function (reason) {
      return reason.indexOf("price_") === 0;
    })
  ) {

    return "COMMERCIAL VERIFICATION REQUIRED";

  }


  if (group.readiness === "ready") {
    return "READY FOR REVIEW";
  }


  return "COMMERCIAL VERIFICATION REQUIRED";

}


// ==========================================================================
// 31. FORMATTING
// ==========================================================================

function cartFormatMoney(value, currency) {

  const amount =
    Number(value);


  if (!isFinite(amount)) {
    return "Pending verification";
  }


  const code =
    String(currency || "NGN");


  try {

    return new Intl.NumberFormat(
      "en-NG",
      {

        style: "currency",

        currency: code,

        minimumFractionDigits: 0,

        maximumFractionDigits: 2

      }
    ).format(amount);

  } catch (error) {

    return (
      code +
      " " +
      amount.toLocaleString("en-NG")
    );

  }

}


function formatCartAge(ms) {

  if (
    ms == null ||
    ms < 0
  ) {

    return "unknown";

  }


  const minutes =
    Math.floor(ms / 60000);


  if (minutes < 1) {
    return "<1m";
  }


  if (minutes < 60) {
    return minutes + "m";
  }


  const hours =
    Math.floor(minutes / 60);


  if (hours < 24) {
    return hours + "h";
  }


  return (
    Math.floor(hours / 24) +
    "d"
  );

}


// ==========================================================================
// 32. REASON HUMANISATION
// ==========================================================================

function humanizeCartReason(reason) {

  const value =
    String(reason || "");


  if (
    value.indexOf("moq_not_met:") === 0
  ) {

    return "Minimum order quantity has not been met.";

  }


  if (
    value.indexOf("price_verification_required:") === 0
  ) {

    return "Current commercial price and terms require verification.";

  }


  if (
    value.indexOf("relationship_action_required:") === 0
  ) {

    return "Current eligible distributor trade relationship requires verification.";

  }


  if (
    value.indexOf("stock_confirmation_required:") === 0
  ) {

    return "Sellable stock availability requires distributor confirmation.";

  }


  if (
    value.indexOf("stock_intelligence_unavailable:") === 0
  ) {

    return "Stock intelligence is unavailable or has no current evidence for this distributor.";

  }


  return value;

}


// ==========================================================================
// 33. HTML ESCAPING
// ==========================================================================

function escapeCartHtml(value) {

  return String(
    value == null ? "" : value
  )

    .replace(/&/g, "&amp;")

    .replace(/</g, "&lt;")

    .replace(/>/g, "&gt;")

    .replace(/"/g, "&quot;")

    .replace(/'/g, "&#039;");

}


function escapeCartAttr(value) {

  return escapeCartHtml(value);

}


// ==========================================================================
// 34. RENDER — MAIN CONSOLE
// ==========================================================================

function renderCart() {

  const container =
    document.getElementById("cart-content");


  if (!container) return;


  const lines =
    cartGet();


  if (!lines.length) {

    container.innerHTML = `

      <section class="gbx-pro-empty">

        <div class="gbx-pro-empty-mark">
          GBX
        </div>

        <div class="gbx-pro-eyebrow">
          PROCUREMENT WORKSPACE
        </div>

        <h2>
          Procurement basket is empty
        </h2>

        <p>
          Select products from distributor catalogues
          to build a structured procurement requirement.
        </p>

        <div class="gbx-pro-empty-foot">
          DEMAND CAPTURE · COMMERCIAL REVIEW · ALLOCATION
        </div>

      </section>

    `;


    return;

  }


  const groups =
    getCartGroups();


  const indicativeValues =
    Object.create(null);


  lines.forEach(function (item) {

    const currency =
      String(item.currency || "NGN");


    const price =
      Number(
        item.price_snapshot &&
        item.price_snapshot.value
      );


    if (
      !isFinite(price) ||
      price < 0
    ) {
      return;
    }


    if (!indicativeValues[currency]) {
      indicativeValues[currency] = 0;
    }


    indicativeValues[currency] +=
      price * (Number(item.qty) || 0);

  });


  const indicativeHtml =
    Object.keys(indicativeValues).map(function (currency) {

      return `

        <strong>
          ${cartFormatMoney(
            indicativeValues[currency],
            currency
          )}
        </strong>

      `;

    }).join("");


  container.innerHTML = `

    <section class="gbx-pro-console">

      <header class="gbx-pro-header">

        <div>

          <div class="gbx-pro-eyebrow">
            GOODSBARNX / PROCUREMENT INTELLIGENCE
          </div>

          <h2>
            Procurement Basket
          </h2>

          <p>
            Consolidated demand, distributor allocation
            and commercial verification.
          </p>

        </div>

        <div class="gbx-pro-header-meta">

          <span>
            ${lines.length} commercial lines
          </span>

          <span>
            ${cartTotalUnits()} total units
          </span>

        </div>

      </header>


      <div class="gbx-pro-notice">

        <strong>
          Procurement intent workspace
        </strong>

        <span>
          No RFQ or order has been sent.
          No stock has been reserved.
          This console records procurement intent only.
        </span>

      </div>


      <div class="gbx-pro-groups">

        ${groups.map(renderCartGroupHtml).join("")}

      </div>


      <footer class="gbx-pro-footer">

        <div>

          <span class="gbx-pro-eyebrow">
            INDICATIVE PROCUREMENT VALUE
          </span>

          <div class="gbx-pro-total-values">
            ${indicativeHtml || "<strong>Pending verification</strong>"}
          </div>

          <small>
            Indicative only. These values are not
            verified commercial commitments.
          </small>

        </div>


        <button
          type="button"
          class="gbx-pro-clear"
          data-cart-action="clear"
        >
          Clear basket
        </button>

      </footer>

    </section>

  `;


  bindCartEvents(container);

}


// ==========================================================================
// 35. DISTRIBUTOR GROUP RENDER
// ==========================================================================

function renderCartGroupHtml(group) {

  const context =
    group.engineContext || {};


  let stockLabel =
    "Stock intelligence unavailable";


  if (context.source === "engine") {

    stockLabel =
      context.rowCount +
      " stock intelligence row(s) available. " +
      "Sellable inventory remains unconfirmed.";

  } else if (context.source === "stale") {

    stockLabel =
      "Stock intelligence signal is stale.";

  }


  const subtotalHtml =
    Object.keys(group.subtotalByCurrency)
      .map(function (currency) {

        const subtotal =
          group.subtotalByCurrency[currency];


        return `

          <strong>
            ${cartFormatMoney(
              subtotal.amount,
              currency
            )}
          </strong>

        `;

      })
      .join("");


  const reasonsHtml =
    group.readiness_reasons.length
      ? `

        <div class="gbx-pro-reasons">

          ${group.readiness_reasons.map(function (reason) {

            return `

              <div>
                ${escapeCartHtml(
                  humanizeCartReason(reason)
                )}
              </div>

            `;

          }).join("")}

        </div>

      `
      : "";


  return `

    <article
      class="gbx-pro-group"
      data-distributor-id="${escapeCartAttr(
        group.distributorId || ""
      )}"
    >

      <header class="gbx-pro-group-head">

        <div>

          <span class="gbx-pro-eyebrow">
            DISTRIBUTOR ALLOCATION
          </span>

          <h3>
            ${escapeCartHtml(
              group.distributorName
            )}
          </h3>

          <span class="gbx-pro-group-count">
            ${group.items.length} commercial line(s)
          </span>

        </div>


        <div class="gbx-pro-readiness">

          <span
            class="gbx-pro-status gbx-pro-status-${escapeCartAttr(
              group.readiness
            )}"
          >
            ${cartReadinessLabel(group)}
          </span>

        </div>

      </header>


      <div class="gbx-pro-stock">

        <span class="gbx-pro-stock-dot"></span>

        ${escapeCartHtml(stockLabel)}

      </div>


      <div class="gbx-pro-lines">

        ${group.items.map(renderCartItemHtml).join("")}

      </div>


      <div class="gbx-pro-group-foot">

        <span>
          Indicative group value
        </span>

        <div>
          ${subtotalHtml || "Pending"}
        </div>

      </div>


      ${reasonsHtml}

    </article>

  `;

}


// ==========================================================================
// 36. LINE RENDER
// ==========================================================================

function renderCartItemHtml(item) {

  const snap =
    item.price_snapshot || {};


  const price =
    Number(snap.value);


  const validPrice =
    isFinite(price) && price >= 0;


  const quantity =
    Number(item.qty) || 1;


  const lineValue =
    validPrice
      ? price * quantity
      : null;


  const verification =
    cartGetPriceVerification(item);


  const image =
    item.image_url

      ? `

        <img
          src="${escapeCartAttr(item.image_url)}"
          alt=""
          loading="lazy"
        >

      `

      : `

        <div class="gbx-pro-image-placeholder">
          GBX
        </div>

      `;


  const evidenceLabel =
    cartStockEvidenceLabel(item.stock_evidence);


  return `

    <div
      class="gbx-pro-line"
      data-line-id="${escapeCartAttr(item.line_id)}"
    >

      <div class="gbx-pro-product">

        <div class="gbx-pro-image">
          ${image}
        </div>


        <div class="gbx-pro-product-info">

          <strong>
            ${escapeCartHtml(item.name)}
          </strong>

          <span>
            ${escapeCartHtml(
              item.sku || "SKU not supplied"
            )}
          </span>

          <small>
            ${escapeCartHtml(
              item.distributorName
            )}
          </small>

          <small>
            ${escapeCartHtml(evidenceLabel)}
          </small>

        </div>

      </div>


      <div class="gbx-pro-commercial">

        <span class="gbx-pro-field-label">
          COMMERCIAL BASIS
        </span>

        <strong>
          ${escapeCartHtml(
            cartBasisLabel(snap.basis)
          )}
        </strong>

        <span
          class="gbx-pro-verification gbx-pro-verification-${escapeCartAttr(
            verification
          )}"
        >
          ${escapeCartHtml(
            verification
              .replace(/_/g, " ")
              .toUpperCase()
          )}
        </span>

      </div>


      <div class="gbx-pro-quantity">

        <span class="gbx-pro-field-label">
          QUANTITY
        </span>

        <div class="gbx-pro-quantity-control">

          <button
            type="button"
            data-cart-action="decrease"
            data-line-id="${escapeCartAttr(item.line_id)}"
            aria-label="Decrease quantity"
          >
            −
          </button>

          <span>
            ${quantity}
          </span>

          <button
            type="button"
            data-cart-action="increase"
            data-line-id="${escapeCartAttr(item.line_id)}"
            aria-label="Increase quantity"
          >
            +
          </button>

        </div>

        <small>
          MOQ: ${Number(item.moq) || 1}
          ${item.unit ? escapeCartHtml(item.unit) : ""}
        </small>

      </div>


      <div class="gbx-pro-line-value">

        <span class="gbx-pro-field-label">
          INDICATIVE VALUE
        </span>

        <strong>

          ${
            lineValue === null

              ? "Pending"

              : cartFormatMoney(
                  lineValue,
                  item.currency
                )

          }

        </strong>


        <button
          type="button"
          class="gbx-pro-remove"
          data-cart-action="remove"
          data-line-id="${escapeCartAttr(item.line_id)}"
        >
          Remove line
        </button>

      </div>

    </div>

  `;

}


// ==========================================================================
// 37. EVENT BINDING
// ==========================================================================

function bindCartEvents(container) {

  if (container.__gbxProcurementBound) {
    return;
  }


  container.__gbxProcurementBound = true;


  container.addEventListener(
    "click",
    handleCartClick
  );

}


// ==========================================================================
// 38. EVENT HANDLER
// ==========================================================================

function handleCartClick(event) {

  const target =
    event.target.closest("[data-cart-action]");


  if (!target) return;


  const action =
    target.getAttribute("data-cart-action");


  const lineId =
    target.getAttribute("data-line-id");


  if (action === "increase") {

    event.preventDefault();


    const item =
      cartFindLine(lineId);


    if (item) {

      setCartQty(
        lineId,
        Number(item.qty) + 1
      );

    }


    return;

  }


  if (action === "decrease") {

    event.preventDefault();


    const item =
      cartFindLine(lineId);


    if (item) {

      setCartQty(
        lineId,
        Number(item.qty) - 1
      );

    }


    return;

  }


  if (action === "remove") {

    event.preventDefault();

    removeFromCart(lineId);

    return;

  }


  if (action === "clear") {

    event.preventDefault();


    if (
      window.confirm(
        "Clear all procurement lines from this basket?"
      )
    ) {

      clearCart();

    }

  }

}


// ==========================================================================
// 39. INITIALISATION
//
// No restoration occurs here.
//
// app.js loads LAST and calls cartRestore(currentUser).
// ==========================================================================

(function cartInit() {

  if (typeof document === "undefined") {
    return;
  }


  if (
    document.readyState === "complete" ||
    document.readyState === "interactive"
  ) {

    setTimeout(function () {

      updateCartBadge();

    }, 0);


  } else {

    document.addEventListener(
      "DOMContentLoaded",
      updateCartBadge,
      { once: true }
    );

  }

})();


// ==========================================================================
// 40. GLOBAL EXPORTS
// ==========================================================================

window.cartRestore =
  cartRestore;

window.addToCart =
  addToCart;

window.setCartQty =
  setCartQty;

window.removeFromCart =
  removeFromCart;

window.clearCart =
  clearCart;

window.clearCartGroup =
  clearCartGroup;

window.updateCartBadge =
  updateCartBadge;

window.renderCart =
  renderCart;

window.getCartGroups =
  getCartGroups;

window.cartPersist =
  cartPersist;

window.cartTotalUnits =
  cartTotalUnits;

window.cartTotalLines =
  cartTotalLines;

window.cartGetPriceVerification =
  cartGetPriceVerification;

window.getCartEngineContext =
  getCartEngineContext;


console.log(
  "[GoodsbarnX] cart.js loaded — V1.8.2.9 Procurement Intent Engine"
);
