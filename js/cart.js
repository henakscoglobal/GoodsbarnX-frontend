// ==========================================================================
// GOODSBARNX — cart.js
// PROCUREMENT BASKET & CONSOLIDATED RFQ CONSOLE
//
// V1.8.3.0 — PROCUREMENT INTENT ENGINE (bugfix release)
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


// FIX: currency must be a 3-letter ISO code before it ever reaches
// Intl.NumberFormat or a fallback string. Prevents HTML injection
// through attacker-controlled `currency` values.
function cartSanitizeCurrency(value) {

  const code =
    String(value || "NGN")
      .toUpperCase()
      .trim();

  return /^[A-Z]{3}$/.test(code)
    ? code
    : "NGN";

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

  // FIX: Number(null) === 0 is valid-looking. Guard explicitly so
  // an absent price is never treated as a real zero price.
  if (
    snap.value === null ||
    snap.value === undefined ||
    snap.value === ""
  ) {
    return "unverified";
  }

  const value = Number(snap.value);

  if (!isFinite(value) || value < 0) {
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
      cartSanitizeCurrency(item.currency || "NGN"),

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
//
// FIX: the previous file had an orphaned trailing fragment after the
// closing brace of this function, making the entire script fail to parse.
// That fragment has been deleted.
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


  // FIX: explicit null/undefined/empty guard before Number()
  const rawPrice = rawSnapshot.value;
  const price =
    (rawPrice === null || rawPrice === undefined || rawPrice === "")
      ? NaN
      : Number(rawPrice);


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


    // FIX: sanitize currency on restore too
    currency:
      cartSanitizeCurrency(item.currency || "NGN"),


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


    // FIX: accept either field name so legacy/legacy-caller data
    // never silently loses the captured relationship snapshot.
    relationship_status_at_add:
      item.relationship_status_at_add ||
      item.relationship_status ||
      "unknown",


    // FIX: added_at was previously lost on reload because addToCart
    // only set created_at and normalize only read added_at.
    added_at:
      item.added_at ||
      item.created_at ||
      cartNow(),


    created_at:
      item.created_at ||
      cartNow(),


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


  // FIX: the previous order was:
  //   cartActiveScope = null;
  //   cartSet([]);
  //   cartIsRestoring = true;
  // which let cartSet fire a persist attempt while cartIsRestoring was
  // still false, producing a spurious "no active scope" warning.
  // Correct order: clear scope, raise the flag, then clear the array.

  cartActiveScope = null;

  cartIsRestoring = true;

  cartSet([]);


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
//
// FIX: the previous file had an orphaned second version of this
// function body appended after its closing brace, making the whole
// script fail to parse. That duplicate has been deleted.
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


  // FIX: Number(null) === 0. Guard before coercion so a missing price
  // is stored as null (unverified) rather than as a real zero.
  const rawPrice = price;
  const numericPrice =
    (rawPrice === null || rawPrice === undefined || rawPrice === "")
      ? NaN
      : Number(rawPrice);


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


  const incoming = {

    line_id:
      cartCreateId(),

    productId:
      product,

    distributorId:
      distributorId || null,

    name:
      String(name || "Product"),

    distributorName:
      distributorName || "Distributor",

    sku:
      options.sku || null,

    brand:
      options.brand || null,

    image_url:
      options.image_url || null,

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

    // FIX: sanitize currency before storage
    currency:
      cartSanitizeCurrency(options.currency || "NGN"),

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

    // FIX: accept both field names so storefront callers do not
    // silently drop the relationship snapshot on restore.
    relationship_status_at_add:
      options.relationship_status_at_add ||
      options.relationship_status ||
      "unknown",

    // FIX: write both added_at and created_at; normalize reads added_at
    // and previously lost it on reload because addToCart only set
    // created_at.
    added_at:
      cartNow(),

    created_at:
      cartNow(),

    updated_at:
      cartNow()

  };


  const existing =
    cartFindMatchingLine(incoming);

  let lineId;

  let merged = false;


  if (existing) {

    lineId = existing.line_id;

    merged = true;

    const next =
      cartGet().map(function (line) {

        if (
          line.line_id !== existing.line_id
        ) {
          return line;
        }

        return {

          ...line,

          qty:
            Number(line.qty) + quantity,

          updated_at:
            cartNow()

        };

      });


    cartSet(next);


  } else {

    lineId = incoming.line_id;

    cartSet([
      ...cartGet(),
      incoming
    ]);

  }


  const persisted =
    cartPersist();


  updateCartBadge();

  renderCart();


  try {

    document.dispatchEvent(
      new CustomEvent(
        "goodsbarnx:cart-added",
        {

          detail: {

            productId:
              product,

            line_id:
              lineId,

            name:
              incoming.name,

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

    line_id: lineId,

    merged: merged,

    reason: "procurement_intent_recorded"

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


    // FIX: Number(null) === 0 created a phantom {amount: 0} subtotal
    // bucket for every null-priced line, which in turn made the
    // "Pending price evidence" fallback in renderCartGroupHtml dead
    // code. Only create a bucket when a real price exists.

    const snap = item.price_snapshot;

    const rawPrice = snap ? snap.value : null;

    const hasValidPrice =
      rawPrice !== null &&
      rawPrice !== undefined &&
      rawPrice !== "" &&
      Number.isFinite(Number(rawPrice)) &&
      Number(rawPrice) >= 0;


    if (hasValidPrice) {

      const currency =
        cartSanitizeCurrency(item.currency || "NGN");

      if (!group.subtotalByCurrency[currency]) {

        group.subtotalByCurrency[currency] = {

          amount: 0,

          lines: 0

        };

      }


      group.subtotalByCurrency[currency].amount +=
        Number(rawPrice) * (Number(item.qty) || 0);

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


  // FIX: sanitize before Intl.NumberFormat AND before the fallback
  // string. Previously the fallback returned attacker-controlled
  // currency verbatim, allowing HTML injection via item.currency.
  const code =
    cartSanitizeCurrency(currency);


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
// 34. PROCUREMENT INTELLIGENCE CONSOLE — PRESENTATION LAYER
// ==========================================================================

function renderCart() {

  const container =
    document.getElementById("cart-content");

  if (!container) return;


  const lines =
    cartGet();

  if (!lines.length) {

    container.innerHTML = `
      <section class="gbx-pro-console gbx-pro-console--empty">
        <header class="gbx-pro-hero">
          <div class="gbx-pro-brandline"><span class="gbx-pro-brandmark">G</span><span>GOODSBARNX <i>/</i> PROCUREMENT INTELLIGENCE</span></div>
          <div class="gbx-pro-hero-copy"><span class="gbx-pro-kicker">BUYER WORKSPACE</span><h1>Procurement<br><em>Basket</em></h1><p>Build a clear, evidence-led purchasing requirement across your distributor network.</p></div>
          <div class="gbx-pro-hero-orbit" aria-hidden="true"><span>GBX</span></div>
        </header>
        <div class="gbx-pro-empty-state"><div class="gbx-pro-empty-icon" aria-hidden="true">＋</div><span class="gbx-pro-kicker">NO ACTIVE PROCUREMENT LINES</span><h2>Your basket is ready.</h2><p>Choose products from distributor catalogues. Your selections will be organised into a structured procurement workspace for review.</p><div class="gbx-pro-empty-flow"><span>01 <b>SELECT</b></span><i></i><span>02 <b>ORGANISE</b></span><i></i><span>03 <b>VERIFY</b></span></div></div>
        <div class="gbx-pro-integrity-note"><span class="gbx-pro-note-symbol">i</span><p><strong>Procurement intent only</strong><br>No RFQ or order is submitted and no stock is reserved from this workspace.</p></div>
      </section>`;

    return;

  }


  const groups =
    getCartGroups();


  const currencyTotals =
    Object.create(null);


  // FIX: Number(null) === 0 previously pulled null-priced lines into
  // the currency totals at value 0. Only count lines with a real
  // price.
  lines.forEach(function (item) {

    const snap =
      item.price_snapshot;

    const rawPrice =
      snap ? snap.value : null;

    const hasValidPrice =
      rawPrice !== null &&
      rawPrice !== undefined &&
      rawPrice !== "" &&
      Number.isFinite(Number(rawPrice)) &&
      Number(rawPrice) >= 0;


    if (hasValidPrice) {

      const currency =
        cartSanitizeCurrency(item.currency || "NGN");

      currencyTotals[currency] =
        (currencyTotals[currency] || 0) +
        Number(rawPrice) * (Number(item.qty) || 0);

    }

  });


  // FIX: removed dead `let reviewCount = 0;` initializer and unused
  // `verifiedCount` accumulator.
  const reviewCount =
    groups.reduce(function (sum, group) {

      return sum + (
        group.readiness === "ready" ? 0 : 1
      );

    }, 0);


  const totalsHtml =
    Object.keys(currencyTotals).length
      ? Object.keys(currencyTotals).map(function (currency) {

          return `<strong>${cartFormatMoney(currencyTotals[currency], currency)}</strong>`;

        }).join("")
      : `<strong class="gbx-pro-pending">Awaiting price evidence</strong>`;


  container.innerHTML = `
    <section class="gbx-pro-console">
      <header class="gbx-pro-hero">
        <div class="gbx-pro-brandline"><span class="gbx-pro-brandmark">G</span><span>GOODSBARNX <i>/</i> PROCUREMENT INTELLIGENCE</span><span class="gbx-pro-live-tag"><b></b> BUYER WORKSPACE</span></div>
        <div class="gbx-pro-hero-layout">
          <div class="gbx-pro-hero-copy"><span class="gbx-pro-kicker">DEMAND • ALLOCATION • COMMERCIAL REVIEW</span><h1>Procurement<br><em>Basket</em></h1><p>One workspace for organising demand and reviewing distributor-side commercial evidence.</p></div>
          <div class="gbx-pro-hero-stamp"><span>GBX</span><small>TRADE<br>INTELLIGENCE</small></div>
        </div>
        <div class="gbx-pro-metrics">
          <div><span>COMMERCIAL LINES</span><strong>${lines.length.toString().padStart(2, "0")}</strong></div>
          <div><span>REQUESTED UNITS</span><strong>${cartTotalUnits().toLocaleString()}</strong></div>
          <div><span>DISTRIBUTORS</span><strong>${groups.length.toString().padStart(2, "0")}</strong></div>
          <div><span>REVIEW REQUIRED</span><strong class="gbx-pro-metric-alert">${reviewCount.toString().padStart(2, "0")}</strong></div>
        </div>
      </header>

      <div class="gbx-pro-integrity-banner"><span class="gbx-pro-integrity-icon">i</span><div><strong>Procurement intent workspace</strong><p>No RFQ or order has been sent. No stock has been reserved. This console records procurement intent only.</p></div><span class="gbx-pro-integrity-state">NOT SUBMITTED</span></div>

      <div class="gbx-pro-section-heading"><div><span class="gbx-pro-kicker">ALLOCATION OVERVIEW</span><h2>Distributor allocation</h2><p>Your procurement lines, organised by distributor.</p></div><span class="gbx-pro-section-count">${groups.length.toString().padStart(2, "0")} <small>PARTNER${groups.length === 1 ? "" : "S"}</small></span></div>
      <div class="gbx-pro-groups">${groups.map(renderCartGroupHtml).join("")}</div>

      <section class="gbx-pro-summary">
        <div class="gbx-pro-summary-head"><div><span class="gbx-pro-kicker">CONSOLIDATED VIEW</span><h2>Procurement summary</h2></div><span class="gbx-pro-summary-lock">INTENT ONLY</span></div>
        <div class="gbx-pro-summary-grid"><div><span>Commercial lines</span><strong>${lines.length}</strong></div><div><span>Requested units</span><strong>${cartTotalUnits().toLocaleString()}</strong></div><div><span>Distributor allocations</span><strong>${groups.length}</strong></div><div><span>Lines requiring review</span><strong class="gbx-pro-summary-alert">${reviewCount}</strong></div></div>
        <div class="gbx-pro-summary-total"><div><span>INDICATIVE PROCUREMENT VALUE</span><small>Non-binding estimate · subject to commercial verification</small></div><div class="gbx-pro-total-values">${totalsHtml}</div></div>
        <div class="gbx-pro-summary-actions"><p>Review and verify commercial terms, trade relationship and sellable stock with the relevant distributor before any purchasing commitment.</p><button type="button" class="gbx-pro-clear" data-cart-action="clear">Clear basket <span aria-hidden="true">↗</span></button></div>
      </section>
      <div class="gbx-pro-bottom-note"><span>GBX / PROCUREMENT INTELLIGENCE</span><span>NO ORDER CREATED · NO STOCK RESERVED</span></div>
    </section>`;


  bindCartEvents(container);

}


function renderCartGroupHtml(group) {

  const context = group.engineContext || {};

  const stockLabel = context.source === "engine"
    ? `${context.rowCount} stock intelligence signal${context.rowCount === 1 ? "" : "s"} available · sellable inventory not confirmed`
    : context.source === "stale"
      ? "Stock intelligence signal is stale"
      : "No current stock intelligence evidence";

  const readiness = cartReadinessLabel(group);

  const statusClass =
    group.readiness === "blocked"
      ? "blocked"
      : group.readiness === "ready"
        ? "ready"
        : "review";

  const subtotalHtml = Object.keys(group.subtotalByCurrency).map(function (currency) {

    return `<strong>${cartFormatMoney(group.subtotalByCurrency[currency].amount, currency)}</strong>`;

  }).join("");

  const reasons = group.readiness_reasons || [];

  const intelligence = [
    {
      label: "Trade relationship",
      value: reasons.some(r => r.indexOf("relationship_") === 0)
        ? "Verification required"
        : "Review status",
      kind: "relationship"
    },
    {
      label: "Commercial terms",
      value: reasons.some(r => r.indexOf("price_") === 0)
        ? "Verification required"
        : "Review required",
      kind: "commercial"
    },
    {
      label: "Sellable stock",
      value: "Distributor confirmation required",
      kind: "stock"
    }
  ];

  return `
    <article class="gbx-pro-group" data-distributor-id="${escapeCartAttr(group.distributorId || "")}">
      <header class="gbx-pro-group-head"><div class="gbx-pro-distributor-avatar">${escapeCartHtml((group.distributorName || "D").trim().charAt(0).toUpperCase())}</div><div class="gbx-pro-distributor-identity"><span class="gbx-pro-kicker">DISTRIBUTOR PARTNER</span><h3>${escapeCartHtml(group.distributorName)}</h3><span>${group.items.length} commercial line${group.items.length === 1 ? "" : "s"} · ${group.items.reduce((n, item) => n + (Number(item.qty) || 0), 0)} requested units</span></div><span class="gbx-pro-status gbx-pro-status-${statusClass}"><b></b>${escapeCartHtml(readiness)}</span></header>
      <div class="gbx-pro-stock-strip"><span class="gbx-pro-stock-icon">◈</span><div><strong>STOCK INTELLIGENCE</strong><span>${escapeCartHtml(stockLabel)}</span></div><span class="gbx-pro-stock-unknown">${context.source === "engine" ? "SIGNAL ONLY" : "UNAVAILABLE"}</span></div>
      <div class="gbx-pro-lines">${group.items.map(renderCartItemHtml).join("")}</div>
      <div class="gbx-pro-intelligence"><div class="gbx-pro-intelligence-title"><span class="gbx-pro-kicker">COMMERCIAL INTELLIGENCE</span><span>VERIFICATION GATE</span></div><div class="gbx-pro-intelligence-grid">${intelligence.map(function (item) { return `<div class="gbx-pro-intel-item"><span class="gbx-pro-intel-mark">!</span><div><small>${item.label}</small><strong>${item.value}</strong></div></div>`; }).join("")}</div></div>
      <footer class="gbx-pro-group-foot"><span>INDICATIVE ALLOCATION VALUE</span><strong>${subtotalHtml || "Pending price evidence"}</strong></footer>
      ${reasons.length ? `<div class="gbx-pro-reasons"><span>REVIEW NOTES</span>${reasons.map(reason => `<p>${escapeCartHtml(humanizeCartReason(reason))}</p>`).join("")}</div>` : ""}
    </article>`;

}


function renderCartItemHtml(item) {

  const snap = item.price_snapshot || {};

  // FIX: Number(null) === 0 previously made null-priced lines render
  // "0" instead of "Pending".
  const rawPrice = snap.value;

  const price =
    (rawPrice === null || rawPrice === undefined || rawPrice === "")
      ? NaN
      : Number(rawPrice);

  const validPrice =
    Number.isFinite(price) && price >= 0;

  const quantity =
    Number(item.qty) || 1;

  const lineValue =
    validPrice ? price * quantity : null;

  const verification =
    cartGetPriceVerification(item);

  const basis =
    cartBasisLabel(snap.basis);

  const evidenceLabel =
    cartStockEvidenceLabel(item.stock_evidence);

  const image = item.image_url
    ? `<img src="${escapeCartAttr(item.image_url)}" alt="${escapeCartAttr(item.name || "Product")}" loading="lazy" onerror="this.parentElement.classList.add('gbx-pro-image-failed');this.remove();">`
    : `<span>GBX</span>`;

  const lineValueHtml =
    lineValue === null
      ? "Pending"
      : cartFormatMoney(lineValue, item.currency);

  return `
    <section class="gbx-pro-line" data-line-id="${escapeCartAttr(item.line_id)}">
      <div class="gbx-pro-line-main"><div class="gbx-pro-image">${image}</div><div class="gbx-pro-product-info"><span class="gbx-pro-product-kicker">PROCUREMENT LINE</span><h4>${escapeCartHtml(item.name)}</h4><div class="gbx-pro-product-meta"><span>${escapeCartHtml(item.sku || "SKU not supplied")}</span>${item.brand ? `<i>·</i><span>${escapeCartHtml(item.brand)}</span>` : ""}</div><span class="gbx-pro-product-source">Allocated to ${escapeCartHtml(item.distributorName || "Distributor")}</span></div><button type="button" class="gbx-pro-remove" data-cart-action="remove" data-line-id="${escapeCartAttr(item.line_id)}" aria-label="Remove ${escapeCartAttr(item.name)} from procurement basket" title="Remove line">×</button></div>
      <div class="gbx-pro-line-data"><div class="gbx-pro-data-cell"><span>COMMERCIAL BASIS</span><strong>${escapeCartHtml(basis)}</strong><em class="gbx-pro-verification">${escapeCartHtml(verification.replace(/_/g, " "))}</em></div><div class="gbx-pro-data-cell"><span>STOCK EVIDENCE</span><strong>${escapeCartHtml(evidenceLabel)}</strong><em class="gbx-pro-evidence-unknown">NOT CONFIRMED</em></div><div class="gbx-pro-data-cell gbx-pro-quantity-cell"><span>REQUESTED QUANTITY</span><div class="gbx-pro-quantity-control"><button type="button" data-cart-action="decrease" data-line-id="${escapeCartAttr(item.line_id)}" aria-label="Decrease quantity">−</button><output aria-live="polite">${quantity}</output><button type="button" data-cart-action="increase" data-line-id="${escapeCartAttr(item.line_id)}" aria-label="Increase quantity">+</button></div><small>MOQ ${Number(item.moq) || 1}${item.unit ? ` · ${escapeCartHtml(item.unit)}` : ""}</small></div></div>
      <div class="gbx-pro-line-value"><div><span>INDICATIVE LINE VALUE</span><strong>${lineValueHtml}</strong></div><small>Indicative only · not a confirmed offer</small></div>
    </section>`;

}


function bindCartEvents(container) {

  if (container.__gbxProcurementBound) return;

  container.__gbxProcurementBound = true;

  container.addEventListener("click", handleCartClick);

}


function handleCartClick(event) {

  // FIX: event.target can theoretically be a Text node, which has no
  // .closest() method. Guard before calling.
  const el = event.target;

  const target =
    el && typeof el.closest === "function"
      ? el.closest("[data-cart-action]")
      : null;

  if (!target) return;


  const action =
    target.getAttribute("data-cart-action");

  const lineId =
    target.getAttribute("data-line-id");


  if (action === "increase" || action === "decrease") {

    event.preventDefault();

    const item = cartFindLine(lineId);

    if (item) {

      setCartQty(
        lineId,
        Number(item.qty) + (action === "increase" ? 1 : -1)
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

    if (window.confirm("Clear all procurement lines from this basket?")) {

      clearCart();

    }

  }

}


// ==========================================================================
// 39. INITIALISATION — app.js restores only after auth resolution.
// ==========================================================================

(function cartInit() {

  if (typeof document === "undefined") return;

  if (
    document.readyState === "complete" ||
    document.readyState === "interactive"
  ) {

    setTimeout(updateCartBadge, 0);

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

window.cartRestore = cartRestore;

window.addToCart = addToCart;

window.setCartQty = setCartQty;

window.removeFromCart = removeFromCart;

window.clearCart = clearCart;

window.clearCartGroup = clearCartGroup;

window.updateCartBadge = updateCartBadge;

window.renderCart = renderCart;

window.getCartGroups = getCartGroups;

window.cartPersist = cartPersist;

window.cartTotalUnits = cartTotalUnits;

window.cartTotalLines = cartTotalLines;

window.cartGetPriceVerification = cartGetPriceVerification;

window.getCartEngineContext = getCartEngineContext;

// Extra exported helper for callers that need to sanitize a currency
// before display without duplicating the regex.
window.cartSanitizeCurrency = cartSanitizeCurrency;


console.log("[GoodsbarnX] cart.js loaded — V1.8.3.0 Elite Procurement Intelligence Console");
