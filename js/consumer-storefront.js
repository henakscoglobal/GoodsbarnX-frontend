// ==========================================================================
// GoodsbarnX — consumer-storefront.js
// B2C retailer storefront. Exposes window.openConsumerStorefront(retailerId),
// which market.js already routes to when a consumer taps "Shop individual units".
//
// Scope:
//   - Renders a retailer's product catalogue inside #storefront-modal.
//   - Product detail sub-sheet with quantity selector + "Buy now".
//   - Calls submit_direct_retail_order on purchase.
//   - Success state; no cart (this is a buy-now flow, not a cart flow).
//
// Does NOT:
//   - Touch B2B storefront logic (storefront.js).
//   - Touch cart logic (cart.js).
//   - Touch the demand panel (demand.js).
// ==========================================================================

(function () {
  "use strict";

  // ---- helpers --------------------------------------------------------
  function csEsc(v) {
    return String(v == null ? "" : v)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#039;");
  }
  function csNum(v, fb) { const n = Number(v); return Number.isFinite(n) ? n : (fb == null ? 0 : fb); }
  function csUuid(v) { return typeof v === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(v); }
  function csMoney(v) { return "₦" + csNum(v, 0).toLocaleString(); }
  function csWarn(m) { console.warn("[GoodsbarnX/consumer-storefront] " + m); }

  // ---- state ----------------------------------------------------------
  let __csCurrent = null; // { retailer, priced: [{ inv, product }] }
  const __csQty = Object.create(null); // product_id -> qty

  // ---- opening --------------------------------------------------------
  async function openConsumerStorefront(retailerId) {
    if (!csUuid(retailerId)) { csWarn("invalid retailer id"); return; }
    if (!currentUser || currentUser.role !== "consumer") {
      alert("Only consumer accounts can shop from retailers. Please log in as a consumer.");
      return;
    }

    const modal = document.getElementById("storefront-modal");
    const content = document.getElementById("storefront-content");
    if (!modal || !content) { csWarn("#storefront-modal missing"); return; }

    __csCurrent = null;
    Object.keys(__csQty).forEach(k => delete __csQty[k]);

    content.innerHTML = '<div class="loading-text">Loading retailer…</div>';
    modal.classList.add("active");

    // Fetch retailer
    const retRes = await sb.from("retailer_profiles")
      .select("id, business_name, location, market, supports_pickup, supports_delivery")
      .eq("id", retailerId)
      .maybeSingle();

    if (retRes.error || !retRes.data) {
      content.innerHTML = '<div class="loading-text">Could not load this retailer.</div>';
      return;
    }
    const retailer = retRes.data;

    // Fetch inventory
    const invRes = await sb.from("retailer_inventory")
      .select("id, product_id, unit_price, units_available, pickup_available, delivery_available")
      .eq("retailer_id", retailerId)
      .eq("is_active", true)
      .gt("units_available", 0);

    if (invRes.error) {
      content.innerHTML = '<div class="loading-text">Could not load products.</div>';
      return;
    }

    const inventory = invRes.data || [];
    if (!inventory.length) {
      content.innerHTML = renderEmptyStorefront(retailer);
      return;
    }

    // Fetch product data for those product_ids
    const productIds = inventory.map(i => i.product_id).filter(Boolean);
    const prodRes = await sb.from("products")
      .select("id, name, sku, brand, image_url, category")
      .in("id", productIds);

    const productMap = {};
    (prodRes.data || []).forEach(p => { productMap[p.id] = p; });

    const priced = inventory
      .map(inv => ({ inv, product: productMap[inv.product_id] }))
      .filter(x => x.product);

    if (!priced.length) {
      content.innerHTML = renderEmptyStorefront(retailer);
      return;
    }

    __csCurrent = { retailer, priced };
    content.innerHTML = renderStorefrontShell(retailer, priced);
  }

  // ---- rendering ------------------------------------------------------
  function renderEmptyStorefront(retailer) {
    return (
      '<div class="cs-shell">' +
        renderHeader(retailer, 0) +
        '<div class="cs-empty">' +
          '<div class="cs-empty-icon">▢</div>' +
          '<div class="cs-empty-title">Nothing in stock right now</div>' +
          '<div class="cs-empty-sub">This retailer has no products available. Check back soon.</div>' +
          '<button type="button" class="cs-empty-close" data-cs-action="close">Close</button>' +
        '</div>' +
      '</div>'
    );
  }

  function renderHeader(retailer, count) {
    const perks = [];
    if (retailer.supports_pickup) perks.push("Pickup");
    if (retailer.supports_delivery) perks.push("Delivery");
    return (
      '<div class="cs-merchant">' +
        '<button type="button" class="cs-close" data-cs-action="close" aria-label="Close">×</button>' +
        '<div class="cs-merchant-name">' + csEsc(retailer.business_name || "Retailer") + '</div>' +
        '<div class="cs-merchant-sub">' +
          csEsc(retailer.location || "") +
          (retailer.market ? ' · ' + csEsc(retailer.market) : "") +
        '</div>' +
        (perks.length
          ? '<div class="cs-merchant-perks">' + perks.map(p => '<span class="cs-perk">' + csEsc(p) + '</span>').join("") + '</div>'
          : "") +
        '<div class="cs-merchant-count">' + count + ' product' + (count === 1 ? "" : "s") + '</div>' +
      '</div>'
    );
  }

  function renderStorefrontShell(retailer, priced) {
    return (
      '<div class="cs-shell">' +
        renderHeader(retailer, priced.length) +
        '<div class="cs-body">' +
          priced.map(x => renderProductCard(x)).join("") +
        '</div>' +
      '</div>'
    );
  }

  function renderProductCard({ inv, product }) {
    const safeId = csEsc(product.id);
    const imgStyle = product.image_url
      ? "background-image:url('" + csEsc(product.image_url) + "');"
      : "";
    const brand = product.brand ? csEsc(product.brand) + " · " : "";
    const sku = csEsc(product.sku || "No SKU");
    return (
      '<button type="button" class="cs-card" data-cs-action="open-product" data-cs-product-id="' + safeId + '">' +
        '<div class="cs-card-img" style="' + imgStyle + '"></div>' +
        '<div class="cs-card-body">' +
          '<div class="cs-card-name">' + csEsc(product.name) + '</div>' +
          '<div class="cs-card-meta">' + brand + sku + '</div>' +
          '<div class="cs-card-footer">' +
            '<span class="cs-card-price">' + csMoney(inv.unit_price) + '</span>' +
            '<span class="cs-card-stock">' + csNum(inv.units_available, 0) + ' in stock</span>' +
          '</div>' +
        '</div>' +
      '</button>'
    );
  }

  // ---- product detail sub-sheet --------------------------------------
  function openProductDetail(productId) {
    if (!__csCurrent) return;
    const entry = __csCurrent.priced.find(x => x.product.id === productId);
    if (!entry) return;

    const { inv, product } = entry;
    const qty = Math.max(1, __csQty[productId] || 1);
    const total = csNum(inv.unit_price, 0) * qty;
    const imgStyle = product.image_url
      ? "background-image:url('" + csEsc(product.image_url) + "');"
      : "";

    const html =
      '<div class="cs-detail" role="dialog" aria-modal="true">' +
        '<div class="cs-detail-backdrop" data-cs-action="close-detail"></div>' +
        '<div class="cs-detail-sheet">' +
          '<div class="cs-detail-topbar">' +
            '<button type="button" class="cs-detail-close" data-cs-action="close-detail" aria-label="Close">×</button>' +
          '</div>' +
          '<div class="cs-detail-image" style="' + imgStyle + '"></div>' +
          '<div class="cs-detail-body">' +
            '<div class="cs-detail-name">' + csEsc(product.name) + '</div>' +
            '<div class="cs-detail-price">' +
              '<span class="cs-detail-price-value">' + csMoney(inv.unit_price) + '</span>' +
              '<span class="cs-detail-price-unit">per unit</span>' +
            '</div>' +
            '<div class="cs-detail-stock">' + csNum(inv.units_available, 0) + ' units available</div>' +
            '<div class="cs-qty-row">' +
              '<button type="button" class="cs-qty-btn" data-cs-action="qty-dec" data-cs-product-id="' + csEsc(productId) + '">−</button>' +
              '<span class="cs-qty-value" data-cs-qty-for="' + csEsc(productId) + '">' + qty + '</span>' +
              '<button type="button" class="cs-qty-btn" data-cs-action="qty-inc" data-cs-product-id="' + csEsc(productId) + '" data-cs-max="' + csNum(inv.units_available, 0) + '">+</button>' +
            '</div>' +
            '<button type="button" class="cs-buy" data-cs-action="buy" data-cs-product-id="' + csEsc(productId) + '">' +
              'Buy now · ' + csMoney(total) +
            '</button>' +
          '</div>' +
        '</div>' +
      '</div>';

    const host = document.getElementById("storefront-content");
    if (!host) return;
    const old = host.querySelector(".cs-detail");
    if (old) old.remove();
    host.insertAdjacentHTML("beforeend", html);
  }

  function closeProductDetail() {
    const host = document.getElementById("storefront-content");
    if (!host) return;
    const d = host.querySelector(".cs-detail");
    if (d) d.remove();
  }

  function syncQty(productId) {
    if (!__csCurrent) return;
    const entry = __csCurrent.priced.find(x => x.product.id === productId);
    if (!entry) return;
    const qty = Math.max(1, __csQty[productId] || 1);
    document.querySelectorAll('[data-cs-qty-for="' + productId + '"]').forEach(el => {
      el.textContent = String(qty);
    });
    const total = csNum(entry.inv.unit_price, 0) * qty;
    document.querySelectorAll('.cs-buy[data-cs-product-id="' + productId + '"]').forEach(btn => {
      btn.textContent = "Buy now · " + csMoney(total);
    });
  }

  // ---- purchase -------------------------------------------------------
  async function buyNow(productId) {
    if (!__csCurrent || !window.sb) return;
    const entry = __csCurrent.priced.find(x => x.product.id === productId);
    if (!entry) return;
    const qty = Math.max(1, __csQty[productId] || 1);

    const btn = document.querySelector('.cs-buy[data-cs-product-id="' + productId + '"]');
    if (btn) { btn.disabled = true; btn.textContent = "Processing…"; }

    try {
      const rpc = await sb.rpc("submit_direct_retail_order", {
        p_retailer_id: __csCurrent.retailer.id,
        p_product_id: productId,
        p_quantity: qty
      });

      if (rpc.error) throw rpc.error;
      const data = rpc.data || {};

      // Show success state
      const host = document.getElementById("storefront-content");
      if (host) {
        host.innerHTML =
          '<div class="cs-shell">' +
            renderHeader(__csCurrent.retailer, __csCurrent.priced.length) +
            '<div class="cs-success">' +
              '<div class="cs-success-icon">✓</div>' +
              '<div class="cs-success-title">Order placed</div>' +
              '<div class="cs-success-sub">' +
                qty + ' unit' + (qty === 1 ? "" : "s") + ' for ' + csMoney(data.total_amount) +
              '</div>' +
              '<div class="cs-success-note">The retailer will confirm your order shortly. You can view it in your profile.</div>' +
              '<button type="button" class="cs-success-close" data-cs-action="close">Done</button>' +
            '</div>' +
          '</div>';
      }
    } catch (err) {
      console.error("[GoodsbarnX/consumer-storefront] buy failed:", err);
      let msg = err.message || String(err);
      if (/Insufficient|Only \d+ unit/i.test(msg)) {
        msg = "Sorry, another buyer just took the remaining stock. Please choose a smaller quantity.";
      } else if (/function .* does not exist/i.test(msg) || err.code === "42883") {
        msg = "Purchasing is being enabled. Please try again shortly.";
      }
      alert("Could not complete purchase: " + msg);
      if (btn) {
        btn.disabled = false;
        btn.textContent = "Buy now · " + csMoney(csNum(entry.inv.unit_price, 0) * qty);
      }
    }
  }

  // ---- delegated handler ---------------------------------------------
  async function handleCsClick(e) {
    const t = e.target.closest("[data-cs-action]");
    if (!t) return;
    const action = t.getAttribute("data-cs-action");
    const productId = t.getAttribute("data-cs-product-id");

    if (action === "close") {
      e.preventDefault(); e.stopPropagation();
      document.getElementById("storefront-modal").classList.remove("active");
      __csCurrent = null;
      return;
    }
    if (action === "open-product") {
      e.preventDefault(); e.stopPropagation();
      if (!csUuid(productId)) return;
      openProductDetail(productId);
      return;
    }
    if (action === "close-detail") {
      e.preventDefault(); e.stopPropagation();
      closeProductDetail();
      return;
    }
    if (action === "qty-inc") {
      e.preventDefault(); e.stopPropagation();
      if (!csUuid(productId)) return;
      const max = parseInt(t.getAttribute("data-cs-max") || "9999", 10);
      const cur = __csQty[productId] || 1;
      if (cur >= max) return;
      __csQty[productId] = cur + 1;
      syncQty(productId);
      return;
    }
    if (action === "qty-dec") {
      e.preventDefault(); e.stopPropagation();
      if (!csUuid(productId)) return;
      const cur = __csQty[productId] || 1;
      __csQty[productId] = Math.max(1, cur - 1);
      syncQty(productId);
      return;
    }
    if (action === "buy") {
      e.preventDefault(); e.stopPropagation();
      if (!csUuid(productId)) return;
      await buyNow(productId);
      return;
    }
  }

  // ---- init -----------------------------------------------------------
  function bindEvents() {
    const modal = document.getElementById("storefront-modal");
    if (!modal || modal.__csBound) return;
    modal.__csBound = true;
    modal.addEventListener("click", handleCsClick);
  }

  if (document.readyState === "complete" || document.readyState === "interactive") {
    setTimeout(bindEvents, 0);
  } else {
    window.addEventListener("DOMContentLoaded", bindEvents);
  }

  // ---- export ---------------------------------------------------------
  window.openConsumerStorefront = openConsumerStorefront;
  console.log("[GoodsbarnX] consumer-storefront.js loaded");
})();
