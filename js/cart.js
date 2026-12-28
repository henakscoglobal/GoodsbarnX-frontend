// ==========================================================================
// GoodsbarnX — cart.js
// Procurement Basket & Consolidated RFQ Console
//
// V1.8.2.8 — PROCUREMENT INTENT ENGINE
//
// ARCHITECTURE:
//   - app.js owns the global cart array.
//   - cart.js owns basket logic, scoped persistence and rendering.
//   - storefront.js continues calling addToCart(...) using its existing API.
//   - No database mutations.
//   - No order creation.
//   - No RFQ submission.
//   - No WhatsApp/contact actions that destroy basket contents.
//
// STORAGE:
//   goodsbarnx_procurement_basket:v1:guest
//   goodsbarnx_procurement_basket:v1:account:<auth_uid>
//
// LEGACY:
//   goodsbarnx_cart is archived as unassigned.
//   It is never automatically attributed to an account.
//
// LINE IDENTITY:
//   product_id + distributor_id + principal context +
//   commercial basis + terms reference + currency.
//
// IMPORTANT:
//   Do not redeclare `cart`.
//   app.js is the sole owner of that variable.
// ==========================================================================


// ==========================================================================
// CONSTANTS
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


// ==========================================================================
// ACTIVE STATE
// ==========================================================================

let cartActiveScope = null;

let cartRestoreGeneration = 0;

let cartIsRestoring = false;

let cartMutationVersion = 0;

let cartRenderBound = false;


// ==========================================================================
// GLOBAL CART BRIDGE
// ==========================================================================

function cartGet() {
  if (typeof window.goodsbarnxGetCart === "function") {
    const value = window.goodsbarnxGetCart();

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

  if (typeof window.goodsbarnxSetCart !== "function") {
    console.error(
      "[GoodsbarnX/cart] app.js cart setter unavailable."
    );

    return false;
  }

  return window.goodsbarnxSetCart(nextCart);
}


// ==========================================================================
// IDENTITY AND SCOPE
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
// HASHING
// ==========================================================================

function cartHash(value) {
  let hash = 0x811c9dc5;

  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }

  return (hash >>> 0).toString(16);
}


// ==========================================================================
// PRICE BASIS
//
// Unknown values remain unknown.
// They are never silently promoted to public pricing.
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
// PRICE VERIFICATION
// ==========================================================================

function cartGetPriceVerification(item) {
  const snap = item && item.price_snapshot;

  if (!snap) {
    return "unverified";
  }

  const value = Number(snap.value);

  if (!isFinite(value) || value < 0) {
    return "unverified";
  }

  if (snap.basis === "negotiable" && value === 0) {
    return "negotiable";
  }

  const timestamp = snap.capturedAt;

  if (!timestamp) {
    return "unverified";
  }

  const captured = new Date(timestamp).getTime();

  if (!isFinite(captured)) {
    return "unverified";
  }

  const age = Date.now() - captured;

  if (age < 0) {
    return "unverified";
  }

  if (age > CART_UNAVAILABLE_AFTER_MS) {
    return "verification_unavailable";
  }

  if (age > CART_STALE_AFTER_MS) {
    return "unverified";
  }

  if (!normalizeCartBasis(snap.basis)) {
    return "unverified";
  }

  if (snap.verificationStatus) {
    return snap.verificationStatus;
  }

  // A timestamp alone is not proof of server verification.
  return "unverified";
}


// ==========================================================================
// STOCK EVIDENCE
//
// Stock intelligence is contextual evidence.
// It is not proof of sellable inventory.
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


// ==========================================================================
// LINE IDENTITY
// ==========================================================================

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


function cartCommercialIdentity(item) {
  const snap = item.price_snapshot || {};

  return JSON.stringify({

    product_id: String(item.productId || ""),

    distributor_id: String(item.distributorId || ""),

    principal_id: String(item.principal_id || ""),

    principal_type: String(item.principal_type || ""),

    currency: String(item.currency || "NGN"),

    price_basis: normalizeCartBasis(snap.basis),

    terms_reference: String(snap.termsRef || "")

  });
}


function cartFindMatchingLine(item) {
  const identity = cartCommercialIdentity(item);

  return cartGet().find(function (existing) {

    return (
      cartCommercialIdentity(existing) === identity
    );

  });
}


// ==========================================================================
// LINE NORMALISATION
// ==========================================================================

function cartNormalizeLine(item) {
  if (!item || typeof item !== "object") {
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

  const snap = item.price_snapshot || {};

  const rawBasis = snap.basis;

  const basis = normalizeCartBasis(rawBasis);

  const price = Number(snap.value);

  const validPrice =
    isFinite(price) && price >= 0;

  const capturedAt =
    snap.capturedAt || null;

  const verification =
    snap.verificationStatus ||
    "unverified";

  const normalized = {

    line_id:
      item.line_id ||
      item.lineId ||
      cartCreateId(),

    productId: productId,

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
      item.distributorName || "Distributor",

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
        snap.termsRef || null,

      capturedAt:
        capturedAt,

      verificationStatus:
        verification

    },

    price_verification_status:
      verification,

    stock_evidence:
      cartNormalizeStockEvidence(
        item.stock_evidence
      ),

    stock_snapshot:
      item.stock_snapshot || null,

    relationship_status_at_add:
      item.relationship_status_at_add || "unknown",

    created_at:
      item.created_at || new Date().toISOString(),

    updated_at:
      item.updated_at || new Date().toISOString()

  };

  return normalized;
}


// ==========================================================================
// LEGACY CART QUARANTINE
//
// An old unscoped basket cannot safely be attributed to a user.
//
// Preserve it as unassigned evidence.
// Do not merge it into guest or account scope.
// ==========================================================================

function cartArchiveLegacy() {
  try {

    const raw = localStorage.getItem(
      CART_LEGACY_KEY
    );

    if (!raw) return false;

    const archiveKey =
      "goodsbarnx_legacy_cart_unassigned:" +
      cartHash(raw);

    if (!localStorage.getItem(archiveKey)) {

      localStorage.setItem(
        archiveKey,
        JSON.stringify({

          status: "unassigned_legacy",

          reason:
            "Legacy basket has no verified account ownership.",

          archivedAt:
            new Date().toISOString(),

          payload:
            raw,

          legacyHash:
            localStorage.getItem(
              CART_LEGACY_HASH_KEY
            )

        })
      );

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
// QUARANTINE
// ==========================================================================

function cartQuarantine(scope, raw, reason) {
  try {

    const key =
      "goodsbarnx_basket_quarantine:" +
      cartHash(String(raw || ""));

    localStorage.setItem(
      key,
      JSON.stringify({

        scope: scope,

        reason: reason,

        quarantinedAt:
          new Date().toISOString(),

        payload:
          raw

      })
    );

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
// PERSISTENCE
// ==========================================================================

function cartPersist() {
  if (cartIsRestoring) return false;

  if (!cartActiveScope) {
    console.warn(
      "[GoodsbarnX/cart] Persistence refused: no active scope."
    );

    return false;
  }

  try {

    const lines = cartGet();

    const payload = JSON.stringify({

      schema_version: CART_SCHEMA_VERSION,

      scope: cartActiveScope,

      updated_at: new Date().toISOString(),

      items: lines

    });

    const storageKey =
      cartGetStorageKey(cartActiveScope);

    const hashKey =
      cartGetHashKey(cartActiveScope);

    localStorage.setItem(storageKey, payload);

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
// STORAGE RESTORATION
// ==========================================================================

async function cartRestore(user) {

  const generation = ++cartRestoreGeneration;

  const requestedScope = cartGetScope(user);

  cartIsRestoring = true;

  try {

    // Legacy storage is never automatically imported.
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

      if (!storedHash) {

        cartQuarantine(
          requestedScope,
          raw,
          "missing_integrity_hash"
        );

      } else if (cartHash(raw) !== storedHash) {

        cartQuarantine(
          requestedScope,
          raw,
          "integrity_hash_mismatch"
        );

      } else {

        try {

          const parsed = JSON.parse(raw);

          if (
            !parsed ||
            parsed.scope !== requestedScope ||
            !Array.isArray(parsed.items)
          ) {

            cartQuarantine(
              requestedScope,
              raw,
              "invalid_scope_or_payload"
            );

          } else {

            restored = parsed.items
              .map(cartNormalizeLine)
              .filter(Boolean);

          }

        } catch (error) {

          cartQuarantine(
            requestedScope,
            raw,
            "invalid_json"
          );

        }

      }

    }

    // Ignore an older restoration if a newer auth transition occurred.
    if (generation !== cartRestoreGeneration) {
      return false;
    }

    cartActiveScope = requestedScope;

    cartSet(restored);

    // Persist only after the requested scope is active.
    if (raw && restored.length) {
      cartPersist();
    }

    console.log(
      "[GoodsbarnX/cart] Basket restored:",
      requestedScope,
      restored.length,
      "lines"
    );

    return true;

  } finally {

    if (generation === cartRestoreGeneration) {
      cartIsRestoring = false;
    }

    if (generation === cartRestoreGeneration) {
      updateCartBadge();
    }

  }

}


// ==========================================================================
// ADD TO PROCUREMENT BASKET
//
// Backward-compatible storefront signature:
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
// The function returns a truthy result object.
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

  const o = opts || {};

  if (!cartActiveScope) {

    console.warn(
      "[GoodsbarnX/cart] Add refused: basket scope not restored."
    );

    return {
      ok: false,
      reason: "basket_scope_unavailable"
    };

  }

  const product = String(productId || "").trim();

  if (!product) {
    return {
      ok: false,
      reason: "invalid_product"
    };
  }

  let quantity = Math.floor(Number(qty));

  if (!isFinite(quantity) || quantity < 1) {
    quantity = 1;
  }

  const moq = Math.max(
    1,
    Math.floor(Number(o.moq) || 1)
  );

  if (quantity < moq) {
    quantity = moq;
  }

  const basis = normalizeCartBasis(
    o.price_basis
  );

  const numericPrice = Number(price);

  const validPrice =
    isFinite(numericPrice) &&
    numericPrice >= 0;

  const snapshot = {

    value:
      validPrice ? numericPrice : null,

    basis:
      basis,

    termsRef:
      o.termsRef || null,

    // Do not manufacture a verification timestamp.
    capturedAt:
      o.price_captured_at ||
      o.price_timestamp ||
      null,

    // Storefront-supplied snapshots are not automatically
    // considered server-verified.
    verificationStatus:
      o.price_verification_status ||
      "unverified"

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
      o.sku || null,

    brand:
      o.brand || null,

    image_url:
      o.image_url || null,

    distributorName:
      distributorName || "Distributor",

    principal_id:
      o.principal_id || null,

    principal_type:
      o.principal_type || null,

    qty:
      quantity,

    moq:
      moq,

    unit:
      o.unit || null,

    currency:
      o.currency || "NGN",

    price_snapshot:
      snapshot,

    price_verification_status:
      snapshot.verificationStatus,

    stock_evidence:
      cartNormalizeStockEvidence(
        o.stock_evidence
      ),

    stock_snapshot:
      o.stock_snapshot || null,

    relationship_status_at_add:
      o.relationship_status_at_add || "unknown",

    created_at:
      new Date().toISOString(),

    updated_at:
      new Date().toISOString()

  };

  const existing = cartFindMatchingLine(line);

  if (existing) {

    existing.qty += quantity;

    existing.updated_at =
      new Date().toISOString();

    // A newly supplied snapshot may update evidence,
    // but does not silently change the commercial identity.
    if (snapshot.capturedAt) {
      existing.price_snapshot = snapshot;
      existing.price_verification_status =
        snapshot.verificationStatus;
    }

  } else {

    cartGet().push(line);

  }

  cartPersist();

  updateCartBadge();

  try {

    document.dispatchEvent(
      new CustomEvent("goodsbarnx:cart-added", {

        detail: {

          productId: product,

          line_id: existing
            ? existing.line_id
            : line.line_id,

          name: name,

          quantity: quantity

        }

      })
    );

  } catch (_) {}

  return {

    ok: true,

    line_id: existing
      ? existing.line_id
      : line.line_id,

    merged: !!existing

  };

}


// ==========================================================================
// LINE MUTATIONS
// ==========================================================================

function setCartQty(lineId, quantity) {

  const lines = cartGet();

  const item = lines.find(function (line) {
    return line.line_id === lineId;
  });

  if (!item) {
    return {
      ok: false,
      reason: "line_not_found"
    };
  }

  let q = Math.floor(Number(quantity));

  if (!isFinite(q) || q <= 0) {
    return removeFromCart(lineId);
  }

  q = Math.max(
    q,
    Number(item.moq) || 1
  );

  item.qty = q;

  item.updated_at =
    new Date().toISOString();

  cartPersist();

  updateCartBadge();

  renderCart();

  return {
    ok: true,
    line_id: lineId,
    quantity: q
  };

}


function removeFromCart(lineId) {

  const lines = cartGet();

  const index = lines.findIndex(function (line) {
    return line.line_id === lineId;
  });

  if (index === -1) {
    return {
      ok: false,
      reason: "line_not_found"
    };
  }

  lines.splice(index, 1);

  cartPersist();

  updateCartBadge();

  renderCart();

  return {
    ok: true,
    line_id: lineId
  };

}


function clearCart() {

  cartSet([]);

  cartPersist();

  updateCartBadge();

  renderCart();

  return {
    ok: true
  };

}


function clearCartGroup(distributorId) {

  const lines = cartGet();

  const remaining = lines.filter(function (line) {
    return line.distributorId !== distributorId;
  });

  cartSet(remaining);

  cartPersist();

  updateCartBadge();

  renderCart();

  return {
    ok: true
  };

}


// ==========================================================================
// BADGE
// ==========================================================================

function cartTotalUnits() {

  return cartGet().reduce(function (sum, item) {

    const quantity = Number(item.qty);

    return sum + (
      isFinite(quantity) && quantity > 0
        ? quantity
        : 0
    );

  }, 0);

}


function updateCartBadge() {

  const badge =
    document.getElementById("cart-badge");

  if (!badge) return;

  const units = cartTotalUnits();

  badge.textContent = units;

  badge.style.display =
    units > 0 ? "block" : "none";

}


// ==========================================================================
// STOCK INTELLIGENCE
//
// No distributor-specific rows means UNKNOWN.
// Never infer healthy stock from missing data.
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

      updatedAt: null

    };

  }

  const rows = snapshot.rows.filter(function (row) {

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

      updatedAt: updatedAt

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

    const urgency = String(
      row.urgency || "UNKNOWN"
    ).toUpperCase();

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

    updatedAt: updatedAt

  };

}


// ==========================================================================
// PRICE AND RELATIONSHIP READINESS
// ==========================================================================

function guardMoqSatisfied(item) {

  const qty = Number(item.qty) || 0;

  const moq = Number(item.moq) || 1;

  if (qty < moq) {

    return {

      ok: false,

      reasons: [
        "moq_not_met:" +
        item.name +
        ":need " + moq +
        ", have " + qty
      ]

    };

  }

  return {
    ok: true,
    reasons: []
  };

}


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


function guardRelationshipActive(group) {

  const relationships = group.items.map(function (item) {

    return String(
      item.relationship_status_at_add || "unknown"
    ).toLowerCase();

  });

  const statuses = Array.from(
    new Set(relationships)
  );

  if (
    statuses.length === 1 &&
    statuses[0] === "active"
  ) {

    return {
      ok: true,
      reasons: []
    };

  }

  return {

    ok: false,

    reasons: [
      "relationship_action_required:" +
      group.distributorName
    ]

  };

}


// ==========================================================================
// GROUPING
//
// Lines are grouped by distributor for review.
// They remain distinct commercial lines.
// ==========================================================================

function getCartGroups() {

  const groups = Object.create(null);

  cartGet().forEach(function (item) {

    const key =
      item.distributorId ||
      "__unassigned__";

    if (!groups[key]) {

      groups[key] = {

        distributorId:
          item.distributorId || null,

        distributorName:
          item.distributorName || "Unassigned distributor",

        items: [],

        subtotal: {

          gross: 0,

          net: 0,

          currency: item.currency || "NGN"

        }

      };

    }

    const group = groups[key];

    group.items.push(item);

    const price = Number(
      item.price_snapshot &&
      item.price_snapshot.value
    );

    const qty = Number(item.qty) || 0;

    if (
      isFinite(price) &&
      price >= 0
    ) {

      group.subtotal.gross +=
        price * qty;

      group.subtotal.net +=
        price * qty;

    }

  });


  return Object.keys(groups).map(function (key) {

    const group = groups[key];

    group.engineContext =
      getCartEngineContext(group.distributorId);

    const reasons = [];

    let blocked = false;

    let review = false;


    group.items.forEach(function (item) {

      const moq =
        guardMoqSatisfied(item);

      const price =
        guardPriceSnapshotFresh(item);

      if (!moq.ok) {
        blocked = true;
        reasons.push.apply(reasons, moq.reasons);
      }

      if (!price.ok) {
        review = true;
        reasons.push.apply(reasons, price.reasons);
      }

    });


    const relationship =
      guardRelationshipActive(group);

    if (!relationship.ok) {

      review = true;

      reasons.push.apply(
        reasons,
        relationship.reasons
      );

    }


    if (
      group.engineContext.source !== "engine"
    ) {

      review = true;

      reasons.push(
        "stock_confirmation_required:" +
        group.distributorName
      );

    }


    group.readiness =
      blocked
        ? "blocked"
        : review
          ? "needs_review"
          : "ready";


    group.readiness_reasons = reasons;

    return group;

  });

}


// ==========================================================================
// READINESS LABELS
// ==========================================================================

function cartReadinessLabel(group) {

  if (group.readiness === "blocked") {
    return "BLOCKED";
  }

  const reasons = group.readiness_reasons || [];

  if (reasons.some(function (reason) {
    return reason.indexOf("relationship_") === 0;
  })) {
    return "RELATIONSHIP ACTION REQUIRED";
  }

  if (reasons.some(function (reason) {
    return reason.indexOf("stock_") === 0;
  })) {
    return "STOCK CONFIRMATION REQUIRED";
  }

  if (reasons.some(function (reason) {
    return reason.indexOf("price_") === 0;
  })) {
    return "COMMERCIAL VERIFICATION REQUIRED";
  }

  if (group.readiness === "ready") {
    return "READY FOR REVIEW";
  }

  return "COMMERCIAL VERIFICATION REQUIRED";

}


// ==========================================================================
// RENDER
// ==========================================================================

function renderCart() {

  const container =
    document.getElementById("cart-content");

  if (!container) return;

  const lines = cartGet();

  if (!lines.length) {

    container.innerHTML = `

      <section class="gbx-pro-empty">

        <div class="gbx-pro-empty-mark">GBX</div>

        <div class="gbx-pro-eyebrow">
          PROCUREMENT WORKSPACE
        </div>

        <h2>Procurement basket is empty</h2>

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


  const groups = getCartGroups();

  container.innerHTML = `

    <section class="gbx-pro-console">

      <header class="gbx-pro-header">

        <div>

          <div class="gbx-pro-eyebrow">
            GOODSBARNX / PROCUREMENT INTELLIGENCE
          </div>

          <h2>Procurement Basket</h2>

          <p>
            Consolidated demand, distributor allocation
            and commercial verification.
          </p>

        </div>

        <div class="gbx-pro-header-meta">

          <span>${lines.length} commercial lines</span>

          <span>${cartTotalUnits()} total units</span>

        </div>

      </header>


      <div class="gbx-pro-notice">

        <strong>Procurement intent workspace</strong>

        <span>
          This basket is not an order, confirmed stock
          reservation or submitted RFQ.
        </span>

      </div>


      <div class="gbx-pro-groups">

        ${groups.map(renderCartGroupHtml).join("")}

      </div>


      <footer class="gbx-pro-footer">

        <div>

          <span class="gbx-pro-eyebrow">
            CURRENT PROCUREMENT VALUE
          </span>

          <strong>
            ${cartFormatMoney(
              lines.reduce(function (sum, item) {

                const value = Number(
                  item.price_snapshot &&
                  item.price_snapshot.value
                );

                return sum +
                  (
                    isFinite(value) && value >= 0
                      ? value * (Number(item.qty) || 0)
                      : 0
                  );

              }, 0)
            )}
          </strong>

          <small>
            Indicative only. Unverified prices excluded
            from commercial commitment.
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
// GROUP RENDER
// ==========================================================================

function renderCartGroupHtml(group) {

  const context =
    group.engineContext || {};

  const stockLabel =
    context.source === "engine"
      ? "Stock intelligence signal available"
      : context.source === "stale"
        ? "Stock intelligence signal is stale"
        : "Stock intelligence unavailable";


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
            ${escapeCartHtml(group.distributorName)}
          </h3>

          <span class="gbx-pro-group-count">
            ${group.items.length} commercial line(s)
          </span>

        </div>

        <div class="gbx-pro-readiness">

          <span
            class="gbx-pro-status gbx-pro-status-${group.readiness}"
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

        <span>Indicative group value</span>

        <strong>
          ${cartFormatMoney(group.subtotal.net)}
        </strong>

      </div>


      ${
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
          : ""
      }

    </article>

  `;

}


// ==========================================================================
// LINE RENDER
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
    validPrice ? price * quantity : null;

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
            ${escapeCartHtml(item.sku || "SKU not supplied")}
          </span>

          <small>
            ${escapeCartHtml(item.distributorName)}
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
          class="gbx-pro-verification gbx-pro-verification-${escapeCartAttr(verification)}"
        >
          ${escapeCartHtml(
            verification.replace(/_/g, " ").toUpperCase()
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

          <span>${quantity}</span>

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
              : cartFormatMoney(lineValue)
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
// EVENTS
// ==========================================================================

function bindCartEvents(container) {

  if (container.__gbxProcurementBound) return;

  container.__gbxProcurementBound = true;

  container.addEventListener(
    "click",
    handleCartClick
  );

}


function handleCartClick(event) {

  const target = event.target.closest(
    "[data-cart-action]"
  );

  if (!target) return;

  const action =
    target.getAttribute("data-cart-action");

  const lineId =
    target.getAttribute("data-line-id");


  if (action === "increase") {

    event.preventDefault();

    const item = cartGet().find(function (line) {
      return line.line_id === lineId;
    });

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

    const item = cartGet().find(function (line) {
      return line.line_id === lineId;
    });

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
// FORMATTING
// ==========================================================================

function cartFormatMoney(value) {

  const amount = Number(value);

  if (!isFinite(amount)) {
    return "Pending verification";
  }

  return "₦" + amount.toLocaleString(
    "en-NG",
    {
      minimumFractionDigits: 0,
      maximumFractionDigits: 2
    }
  );

}


function formatCartAge(ms) {

  if (ms == null || ms < 0) {
    return "unknown";
  }

  const minutes =
    Math.floor(ms / 60000);

  if (minutes < 1) return "<1m";

  if (minutes < 60) {
    return minutes + "m";
  }

  const hours =
    Math.floor(minutes / 60);

  if (hours < 24) {
    return hours + "h";
  }

  return Math.floor(hours / 24) + "d";

}


function humanizeCartReason(reason) {

  const value = String(reason || "");

  if (value.indexOf("moq_not_met:") === 0) {
    return "Minimum order quantity has not been met.";
  }

  if (value.indexOf("price_verification_required:") === 0) {
    return "Current commercial price and terms require verification.";
  }

  if (value.indexOf("relationship_action_required:") === 0) {
    return "Confirm an eligible trade relationship before proceeding with distributor procurement.";
  }

  if (value.indexOf("stock_confirmation_required:") === 0) {
    return "Distributor stock availability requires confirmation.";
  }

  return value;

}


// ==========================================================================
// HELPERS
// ==========================================================================

function escapeCartHtml(value) {

  return String(value == null ? "" : value)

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
// LEGACY FUNCTION COMPATIBILITY
//
// Old order/RFQ submission functions are intentionally not exposed.
// This prevents existing UI code from accidentally creating orders
// through the procurement basket.
//
// No submitCartGroupOrder() implementation.
// No submitCartGroupWhatsApp() implementation.
// No submitCartGroupContact() implementation.
// ==========================================================================


// ==========================================================================
// INITIALISATION
//
// app.js loads LAST.
//
// cart.js must not restore a basket before authentication resolves.
// app.js calls cartRestore(currentUser).
// ==========================================================================

(function cartInit() {

  if (typeof document === "undefined") return;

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
// GLOBAL EXPORTS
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


console.log(
  "[GoodsbarnX] cart.js loaded — V1.8.2.8 Procurement Intent Engine"
);
