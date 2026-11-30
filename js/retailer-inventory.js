// ==========================================================================
// GoodsbarnX — retailer-inventory.js
// Retailer dashboard for managing B2C inventory (retailer_inventory).
// ==========================================================================

(function () {
  "use strict";

  function riEsc(v) { return String(v == null ? "" : v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;"); }
  function riMoney(v) { return "₦" + Number(v || 0).toLocaleString(); }

  // --- Load Shelf --------------------------------------------------------
  async function loadRetailerInventory() {
    if (!currentUser || currentUser.role !== "retailer") return;
    const listEl = document.getElementById("retail-inventory-list");
    if (!listEl) return;

    listEl.innerHTML = '<div class="loading-text">Syncing shelf…</div>';

    const { data: inv, error } = await sb.from("retailer_inventory")
      .select("id, product_id, unit_price, units_available, is_active, products(name, image_url, brand)")
      .eq("retailer_id", currentUser.id)
      .order("created_at", { ascending: false });

    if (error) {
      listEl.innerHTML = '<div class="loading-text" style="color:var(--danger);">Error loading inventory.</div>';
      return;
    }

    if (!inv || inv.length === 0) {
      listEl.innerHTML = '<div class="ri-empty">Your shelf is empty. Add products above to start selling.</div>';
      return;
    }

    listEl.innerHTML = inv.map(item => {
      const p = item.products || {};
      const safeId = riEsc(item.id);
      const imgStyle = p.image_url ? `background-image:url('${riEsc(p.image_url)}')` : "";
      const activeClass = item.is_active ? "ri-active" : "ri-inactive";
      const activeLabel = item.is_active ? "Active" : "Hidden";
      
      return `
        <div class="ri-card ${activeClass}">
          <div class="ri-card-img" style="${imgStyle}"></div>
          <div class="ri-card-body">
            <div class="ri-card-name">${riEsc(p.name || "Unknown Product")}</div>
            <div class="ri-card-brand">${riEsc(p.brand || "")}</div>
            <div class="ri-card-meta">
              <span class="ri-price">${riMoney(item.unit_price)}</span>
              <span class="ri-stock">${item.units_available} in stock</span>
            </div>
          </div>
          <div class="ri-card-actions">
            <span class="ri-status ${activeClass}">${activeLabel}</span>
            <button class="ri-btn ri-btn-edit" onclick="riEditStock('${safeId}', ${item.units_available})">Edit Stock</button>
            <button class="ri-btn ri-btn-toggle" onclick="riToggleActive('${safeId}', ${item.is_active})">${item.is_active ? 'Hide' : 'Show'}</button>
          </div>
        </div>
      `;
    }).join("");
  }

  // --- Add Product Modal -------------------------------------------------
  window.openAddRetailProductModal = function () {
    document.getElementById("ri-search-input").value = "";
    document.getElementById("ri-search-results").innerHTML = "";
    document.getElementById("ri-price-form").style.display = "none";
    document.getElementById("ri-add-status").innerText = "";
    document.getElementById("add-retail-product-modal").classList.add("active");
  };

  window.closeAddRetailProductModal = function () {
    document.getElementById("add-retail-product-modal").classList.remove("active");
  };

  // --- Search Master Catalog ---------------------------------------------
  let __riSearchTimeout = null;
  window.riSearchMasterCatalog = function (query) {
    clearTimeout(__riSearchTimeout);
    const resultsEl = document.getElementById("ri-search-results");
    
    if (query.length < 2) {
      resultsEl.innerHTML = "";
      return;
    }

    __riSearchTimeout = setTimeout(async () => {
      resultsEl.innerHTML = '<div class="loading-text">Searching…</div>';
      const { data, error } = await sb.from("products")
        .select("id, name, brand, sku, image_url")
        .eq("status", "active")
        .ilike("name", `%${query}%`)
        .limit(5);

      if (error || !data.length) {
        resultsEl.innerHTML = '<div class="loading-text">No matching products found.</div>';
        return;
      }

      resultsEl.innerHTML = data.map(p => `
        <div class="ri-search-item" onclick="riSelectProduct('${riEsc(p.id)}', '${riEsc(p.name).replace(/'/g, "\\'")}')">
          <div class="ri-search-name">${riEsc(p.name)}</div>
          <div class="ri-search-brand">${riEsc(p.brand || p.sku || "")}</div>
        </div>
      `).join("");
    }, 300);
  };

  // --- Select Product & Show Price Form ----------------------------------
  window.riSelectProduct = function (id, name) {
    document.getElementById("ri-search-input").value = name;
    document.getElementById("ri-search-results").innerHTML = "";
    document.getElementById("ri-selected-product-id").value = id;
    document.getElementById("ri-selected-product-name").innerText = "Configure: " + name;
    document.getElementById("ri-price-form").style.display = "block";
    document.getElementById("ri-input-price").value = "";
    document.getElementById("ri-input-stock").value = "10";
    document.getElementById("ri-input-price").focus();
  };

  // --- Save Product to Shelf ---------------------------------------------
  window.riAddProductToShelf = async function () {
    const pid = document.getElementById("ri-selected-product-id").value;
    const price = parseFloat(document.getElementById("ri-input-price").value);
    const stock = parseInt(document.getElementById("ri-input-stock").value, 10);
    const statusEl = document.getElementById("ri-add-status");
    const btn = document.getElementById("ri-save-btn");

    if (!pid || !price || price <= 0 || !stock || stock < 0) {
      statusEl.innerText = "Enter a valid price and stock.";
      return;
    }

    btn.innerText = "Saving…"; btn.disabled = true;

    const { error } = await sb.from("retailer_inventory").upsert({
      retailer_id: currentUser.id,
      product_id: pid,
      unit_price: price,
      units_available: stock,
      location: currentUser.location || "Unknown",
      is_active: true
    }, { onConflict: "retailer_id, product_id" });

    if (error) {
      statusEl.innerText = "Error: " + error.message;
      btn.innerText = "Add to Shelf"; btn.disabled = false;
      return;
    }

    statusEl.innerText = "Added successfully!";
    setTimeout(() => {
      window.closeAddRetailProductModal();
      loadRetailerInventory();
    }, 800);
  };

  // --- Edit Stock --------------------------------------------------------
  window.riEditStock = async function (invId, currentStock) {
    const newStock = prompt("Enter new stock quantity:", currentStock);
    if (newStock === null) return;
    
    const qty = parseInt(newStock, 10);
    if (isNaN(qty) || qty < 0) {
      alert("Please enter a valid number.");
      return;
    }

    const { error } = await sb.from("retailer_inventory").update({ units_available: qty }).eq("id", invId);
    if (error) {
      alert("Failed to update stock: " + error.message);
      return;
    }
    loadRetailerInventory();
  };

  // --- Toggle Active -----------------------------------------------------
  window.riToggleActive = async function (invId, isCurrentlyActive) {
    const { error } = await sb.from("retailer_inventory").update({ is_active: !isCurrentlyActive }).eq("id", invId);
    if (error) {
      alert("Failed to update status: " + error.message);
      return;
    }
    loadRetailerInventory();
  };

  // --- Register Screen Loader --------------------------------------------
  if (typeof registerScreenLoader === "function") {
    registerScreenLoader("retail-dashboard", loadRetailerInventory);
  }

  console.log("[GoodsbarnX] retailer-inventory.js loaded");
})();
