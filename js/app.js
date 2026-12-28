// ==========================================================================
// GoodsbarnX — app.js
// Global state declarations + application initialization.
// Plain global script. Loads LAST (Canon §10).
//
// V1.8.2.8 — Procurement Basket Integration Boundary.
//
// RETAINED:
//   - V1.8.2.7 login remediation.
//   - app.js is sole owner of selectedSignupRole.
//   - app.js is sole owner of currentUser.
//   - app.js is sole owner of cart.
//   - showAppShell() authentication boundary.
//   - auth-booting veil protection.
//   - Supabase connectivity diagnostic.
//   - Default screen-loader safety net.
//   - Existing global application state.
//
// PROCUREMENT BASKET CHANGES:
//   - Removes eager, unscoped legacy cart restoration.
//   - Exposes controlled cart getter/setter bridges.
//   - Restores basket only after authentication resolution.
//   - Re-restores basket after authentication state changes.
//   - Updates badge after basket restoration.
//   - Delegates account/guest storage isolation to cart.js.
//
// IMPORTANT:
//   cart.js must implement cartRestore(user).
//   app.js does not implement basket persistence, migration,
//   hashing, integrity verification, or commercial logic.
// ==========================================================================


// --------------------------------------------------------------------------
// GLOBAL APPLICATION STATE
//
// Declared once, at file scope.
// Other modules must not redeclare these identifiers.
// --------------------------------------------------------------------------

let selectedSignupRole = "buyer";
let currentUser = null;
let productImageFile = null;

let allDistributors = [];
let allBuyers = [];

let activeCategory = "All";

let selectedContactName = "";
let selectedContactType = "";
let selectedContactId = "";

let selectedTier = "";

let userFavourites = new Set();

let disputeTargetId = "";
let disputeTargetName = "";


// --------------------------------------------------------------------------
// CART OWNERSHIP
//
// app.js owns the cart array.
// cart.js accesses it through these controlled bridges.
//
// Do not restore goodsbarnx_cart here.
// Do not read an unscoped legacy basket here.
// Do not redeclare `cart` in cart.js.
// --------------------------------------------------------------------------

let cart = [];

window.goodsbarnxGetCart = function () {
  return cart;
};

window.goodsbarnxSetCart = function (nextCart) {
  if (!Array.isArray(nextCart)) {
    console.error(
      "[GoodsbarnX/app] Refused invalid cart state. Expected an array."
    );

    return false;
  }

  cart = nextCart;

  return true;
};


// --------------------------------------------------------------------------
// CART RESTORATION BOUNDARY
//
// cart.js owns the implementation of cartRestore(user).
//
// currentUser is:
//   - authenticated user object when signed in;
//   - null when operating as a guest.
//
// This function does not determine account identity or principal identity.
// Those responsibilities belong to cart.js.
// --------------------------------------------------------------------------

async function restoreProcurementBasket(user) {
  if (typeof cartRestore !== "function") {
    console.warn(
      "[GoodsbarnX/app] cartRestore() unavailable. " +
      "Procurement basket restoration deferred until cart.js loads."
    );

    return false;
  }

  try {
    await cartRestore(user || null);
    return true;

  } catch (error) {
    console.error(
      "[GoodsbarnX/app] Procurement basket restoration failed:",
      error
    );

    return false;
  }
}


// --------------------------------------------------------------------------
// GREETING
//
// app.js owns this function.
// --------------------------------------------------------------------------

function updateGreeting() {
  const el = document.getElementById("greeting-name");

  if (!el) return;

  if (currentUser) {
    const displayName =
      currentUser.business_name ||
      currentUser.full_name ||
      "User";

    el.textContent = displayName;

  } else {
    el.textContent = "User";
  }
}


// --------------------------------------------------------------------------
// AUTH STATE LISTENER
//
// auth.js dispatches "auth-state-changed" after authentication resolution.
//
// The basket must follow the resolved account identity:
//
//   Account A -> Account A basket
//   Account B -> Account B basket
//   Logout    -> Guest basket
//
// Badge refresh happens after restoration, not before.
//
// cartRestore() must safely handle repeated calls.
// --------------------------------------------------------------------------

window.addEventListener("auth-state-changed", async function () {

  updateGreeting();

  const restored = await restoreProcurementBasket(currentUser);

  if (restored && typeof updateCartBadge === "function") {
    try {
      updateCartBadge();

    } catch (error) {
      console.warn(
        "[GoodsbarnX/app] Cart badge refresh failed:",
        error
      );
    }
  }

});


// --------------------------------------------------------------------------
// APPLICATION INITIALIZATION
//
// Order:
//
//   1. Resolve current user.
//   2. Restore the correct guest/account basket.
//   3. Reveal app shell if authenticated.
//   4. Update greeting.
//   5. Confirm Supabase connectivity.
//   6. Load distributors and buyers.
//   7. Update cart badge.
//   8. Register default screen loaders.
//
// Authentication resolution remains the single auth boundary.
//
// The auth screen is always un-veiled in finally.
// --------------------------------------------------------------------------

(async function initializeGoodsbarnX() {

  console.log(
    "[GoodsbarnX] initializing — V1.8.2.8 Procurement Basket Boundary"
  );

  try {

    // ----------------------------------------------------------------------
    // 1. AUTHENTICATION RESOLUTION
    // ----------------------------------------------------------------------

    try {

      await loadCurrentUser();

    } catch (error) {

      console.error(
        "[GoodsbarnX] auth resolution failed:",
        error
      );

    }


    // ----------------------------------------------------------------------
    // 2. RESTORE CORRECT PROCUREMENT BASKET
    //
    // This happens only after loadCurrentUser() settles.
    //
    // cart.js determines whether to restore:
    //   - authenticated account scope;
    //   - guest scope.
    //
    // Legacy unscoped data is not automatically attributed here.
    // ----------------------------------------------------------------------

    await restoreProcurementBasket(currentUser);


    // ----------------------------------------------------------------------
    // 3. REVEAL APPLICATION SHELL
    // ----------------------------------------------------------------------

    if (currentUser) {

      if (typeof window.showAppShell === "function") {

        window.showAppShell();

      } else {

        // auth.js unavailable: prevent a valid session from being stranded.

        document.body.classList.remove(
          "auth-active",
          "auth-booting"
        );

        const authShell = document.getElementById("auth-shell");
        const app = document.getElementById("app");

        if (authShell) {
          authShell.style.display = "none";
        }

        if (app) {
          app.style.display = "block";
        }

      }

    } else {

      // Not authenticated: ensure auth screen is visible.

      document.body.classList.remove("auth-booting");

    }


    // ----------------------------------------------------------------------
    // 4. GREETING
    // ----------------------------------------------------------------------

    updateGreeting();


    // ----------------------------------------------------------------------
    // 5. SUPABASE CONNECTIVITY DIAGNOSTIC
    // ----------------------------------------------------------------------

    if (typeof testSupabaseConnection === "function") {

      try {

        await testSupabaseConnection();

      } catch (error) {

        console.error(
          "[GoodsbarnX] Supabase connection test failed:",
          error
        );

      }

    }


    // ----------------------------------------------------------------------
    // 6. INITIAL MARKET DATA
    // ----------------------------------------------------------------------

    if (typeof loadDistributorsAndBuyers === "function") {

      try {

        await loadDistributorsAndBuyers();

      } catch (error) {

        console.error(
          "[GoodsbarnX] initial market load failed:",
          error
        );

      }

    }


    // ----------------------------------------------------------------------
    // 7. CART BADGE
    // ----------------------------------------------------------------------

    if (typeof updateCartBadge === "function") {

      try {

        updateCartBadge();

      } catch (error) {

        console.warn(
          "[GoodsbarnX/app] Initial cart badge update failed:",
          error
        );

      }

    }


    // ----------------------------------------------------------------------
    // 8. DEFAULT SCREEN LOADERS
    // ----------------------------------------------------------------------

    registerDefaultScreenLoaders();


    console.log(
      "[GoodsbarnX] initialized successfully"
    );


  } catch (error) {

    console.error(
      "[GoodsbarnX] initialization failed:",
      error
    );

  } finally {

    // Never leave the auth screen veiled.

    document.body.classList.remove("auth-booting");

  }

})();


// --------------------------------------------------------------------------
// DEFAULT SCREEN LOADERS
//
// Registered only if a feature module has not already registered
// a loader for the same screen.
//
// Real feature modules retain ownership of their own loaders.
// --------------------------------------------------------------------------

function registerDefaultScreenLoaders() {

  if (typeof registerScreenLoader !== "function") return;

  if (typeof getScreenLoader !== "function") return;


  const fallbacks = [

    ["market",       "market.js",       "loadDistributorsAndBuyers"],

    ["inquiries",    "inquiries.js",    null],

    ["trust",        "trust.js",        "loadTrustData"],

    ["profile",      "profile.js",      "loadProfile"],

    ["products",     "products.js",     "loadProductsManagement"],

    ["staff",        "staff.js",        "loadStaff"],

    ["agent",        "agent.js",        "loadMyAgentRelationships"],

    ["upgrade",      "upgrade.js",      "loadUpgradeScreen"],

    ["cart",         "cart.js",         "renderCart"],

    ["relationship", "relationship.js", null]

  ];


  fallbacks.forEach(([screen, owner, fnName]) => {

    // Preserve an existing feature-owned loader.

    if (getScreenLoader(screen)) return;


    // Register actual function when available.

    if (fnName && typeof window[fnName] === "function") {

      registerScreenLoader(
        screen,
        window[fnName]
      );

    } else {

      // Named fallback: never silently pretend the feature loaded.

      registerScreenLoader(screen, function () {

        console.warn(
          "[GoodsbarnX/app] fallback loader for '" +
          screen +
          "' invoked; expected owner: " +
          owner +
          "."
        );

      });

    }

  });

}


// --------------------------------------------------------------------------
// EXPORTS
// --------------------------------------------------------------------------

window.updateGreeting = updateGreeting;

window.registerDefaultScreenLoaders =
  registerDefaultScreenLoaders;


console.log("[GoodsbarnX] app.js loaded.");
