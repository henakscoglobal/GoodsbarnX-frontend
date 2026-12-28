// ==========================================================================
// GoodsbarnX — app.js
// Global state declarations + application initialization.
// Plain global script. Loads LAST.
//
// V1.8.2.8.1 — Procurement Basket Integration Hardening.
//
// OWNERSHIP:
//   app.js owns currentUser.
//   app.js owns selectedSignupRole.
//   app.js owns cart.
//   cart.js owns basket logic and persistence.
//
// PRESERVED:
//   - Existing application state.
//   - Login remediation.
//   - Authentication shell boundary.
//   - Supabase connectivity diagnostic.
//   - Default screen-loader safety net.
//   - Existing screen ownership.
//
// BASKET BOUNDARY:
//   - No unscoped localStorage restoration.
//   - Restore only after authentication resolution.
//   - Account/guest isolation delegated to cart.js.
//   - Prevent stale asynchronous restores from winning.
//   - Refresh badge after successful restoration.
// ==========================================================================


// --------------------------------------------------------------------------
// GLOBAL APPLICATION STATE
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
// --------------------------------------------------------------------------

let cart = [];

window.goodsbarnxGetCart = function () {
  return cart;
};

window.goodsbarnxSetCart = function (nextCart) {

  if (!Array.isArray(nextCart)) {

    console.error(
      "[GoodsbarnX/app] Refused invalid cart state."
    );

    return false;
  }

  cart = nextCart;

  return true;
};


// --------------------------------------------------------------------------
// BASKET RESTORATION
//
// Prevent overlapping asynchronous restoration requests.
//
// Each request receives a sequence number.
// Only the latest request is allowed to complete the UI refresh.
//
// cart.js must expose window.cartRestore.
// --------------------------------------------------------------------------

let basketRestoreSequence = 0;

async function restoreProcurementBasket(user) {

  const sequence = ++basketRestoreSequence;

  if (typeof window.cartRestore !== "function") {

    console.warn(
      "[GoodsbarnX/app] cartRestore() unavailable. " +
      "Basket restoration deferred."
    );

    return false;
  }

  try {

    await window.cartRestore(user || null);

    // A newer authentication event has superseded this request.
    if (sequence !== basketRestoreSequence) {
      return false;
    }

    return true;

  } catch (error) {

    console.error(
      "[GoodsbarnX/app] Basket restoration failed:",
      error
    );

    return false;
  }
}


// --------------------------------------------------------------------------
// GREETING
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
// auth.js must update currentUser before dispatching this event.
//
// Account A -> Account A basket
// Account B -> Account B basket
// Logout    -> Guest basket
// --------------------------------------------------------------------------

window.addEventListener(
  "auth-state-changed",
  async function () {

    updateGreeting();

    const restored =
      await restoreProcurementBasket(currentUser);

    if (!restored) return;

    if (typeof window.updateCartBadge === "function") {

      try {

        window.updateCartBadge();

      } catch (error) {

        console.warn(
          "[GoodsbarnX/app] Cart badge refresh failed:",
          error
        );

      }

    }

  }
);


// --------------------------------------------------------------------------
// APPLICATION INITIALIZATION
// --------------------------------------------------------------------------

(async function initializeGoodsbarnX() {

  console.log(
    "[GoodsbarnX] Initializing — V1.8.2.8.1"
  );

  try {

    // ----------------------------------------------------------------------
    // 1. RESOLVE AUTHENTICATION
    // ----------------------------------------------------------------------

    try {

      await loadCurrentUser();

    } catch (error) {

      console.error(
        "[GoodsbarnX] Authentication resolution failed:",
        error
      );

    }


    // ----------------------------------------------------------------------
    // 2. RESTORE AUTHENTICATED OR GUEST BASKET
    // ----------------------------------------------------------------------

    await restoreProcurementBasket(currentUser);


    // ----------------------------------------------------------------------
    // 3. REVEAL APPLICATION SHELL
    // ----------------------------------------------------------------------

    if (currentUser) {

      if (typeof window.showAppShell === "function") {

        window.showAppShell();

      } else {

        document.body.classList.remove(
          "auth-active",
          "auth-booting"
        );

        const authShell =
          document.getElementById("auth-shell");

        const app =
          document.getElementById("app");

        if (authShell) {
          authShell.style.display = "none";
        }

        if (app) {
          app.style.display = "block";
        }

      }

    } else {

      document.body.classList.remove("auth-booting");

    }


    // ----------------------------------------------------------------------
    // 4. GREETING
    // ----------------------------------------------------------------------

    updateGreeting();


    // ----------------------------------------------------------------------
    // 5. SUPABASE CONNECTIVITY
    // ----------------------------------------------------------------------

    if (typeof testSupabaseConnection === "function") {

      try {

        await testSupabaseConnection();

      } catch (error) {

        console.error(
          "[GoodsbarnX] Supabase diagnostic failed:",
          error
        );

      }

    }


    // ----------------------------------------------------------------------
    // 6. INITIAL MARKET DATA
    // ----------------------------------------------------------------------

    if (
      typeof loadDistributorsAndBuyers === "function"
    ) {

      try {

        await loadDistributorsAndBuyers();

      } catch (error) {

        console.error(
          "[GoodsbarnX] Initial market load failed:",
          error
        );

      }

    }


    // ----------------------------------------------------------------------
    // 7. INITIAL BASKET BADGE
    // ----------------------------------------------------------------------

    if (typeof window.updateCartBadge === "function") {

      try {

        window.updateCartBadge();

      } catch (error) {

        console.warn(
          "[GoodsbarnX/app] Initial badge update failed:",
          error
        );

      }

    }


    // ----------------------------------------------------------------------
    // 8. REGISTER DEFAULT SCREEN LOADERS
    // ----------------------------------------------------------------------

    registerDefaultScreenLoaders();


    console.log(
      "[GoodsbarnX] Initialization completed."
    );


  } catch (error) {

    console.error(
      "[GoodsbarnX] Initialization failed:",
      error
    );

  } finally {

    document.body.classList.remove("auth-booting");

  }

})();


// --------------------------------------------------------------------------
// DEFAULT SCREEN LOADERS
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

    if (getScreenLoader(screen)) return;

    if (
      fnName &&
      typeof window[fnName] === "function"
    ) {

      registerScreenLoader(
        screen,
        window[fnName]
      );

    } else {

      registerScreenLoader(
        screen,
        function () {

          console.warn(
            "[GoodsbarnX/app] Fallback loader invoked: " +
            screen +
            ". Expected owner: " +
            owner
          );

        }
      );

    }

  });

}


// --------------------------------------------------------------------------
// GLOBAL EXPORTS
// --------------------------------------------------------------------------

window.updateGreeting = updateGreeting;

window.restoreProcurementBasket =
  restoreProcurementBasket;

window.registerDefaultScreenLoaders =
  registerDefaultScreenLoaders;


console.log(
  "[GoodsbarnX] app.js loaded — V1.8.2.8.1"
);
