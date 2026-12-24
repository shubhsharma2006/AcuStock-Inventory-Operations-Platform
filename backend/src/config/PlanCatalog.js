/**
 * PlanCatalog — Server-authoritative single source of truth for subscription plans.
 * Prices are configured in standard units and minor units (paise for INR, cents for USD)
 * to avoid floating point ambiguity.
 */

const PLANS = {
  free: {
    id: 'free',
    name: 'Free Sandbox',
    description: 'Essential inventory & counter billing sandbox for solo operators.',
    price: {
      INR: 0,
      USD: 0,
    },
    annualPrice: {
      INR: 0,
      USD: 0,
    },
    priceMinor: {
      INR: 0,
      USD: 0,
    },
    annualPriceMinor: {
      INR: 0,
      USD: 0,
    },
    limits: {
      maxUsers: 5,
      maxItems: 100,
      maxWarehouses: 1,
      maxStorage: 256, // MB
      maxAiQueries: 50,
      maxOcrScans: 10,
    },
    allowedProfiles: ['GENERAL_INVENTORY', 'PHARMACY_RETAIL'],
    features: [
      'Up to 5 team members & 1 warehouse',
      '100 active catalog SKUs',
      'Basic Stock IN, Stock OUT & Counter POS',
      'AcuBot AI Copilot (50 queries/mo)',
      'AI Invoice OCR (10 scans/mo)',
      'Community support'
    ]
  },
  starter: {
    id: 'starter',
    name: 'POS & Inventory Starter',
    description: 'Built for growing retail stores, medical shops, and single/dual-branch teams.',
    price: {
      INR: 999,
      USD: 29,
    },
    annualPrice: {
      INR: 9990, // 2 months free
      USD: 290,
    },
    priceMinor: {
      INR: 99900, // 999 INR = 99,900 paise
      USD: 2900,  // 29 USD = 2,900 cents
    },
    annualPriceMinor: {
      INR: 999000,
      USD: 29000,
    },
    limits: {
      maxUsers: 15,
      maxItems: 2000,
      maxWarehouses: 2,
      maxStorage: 2048, // 2GB
      maxAiQueries: 500,
      maxOcrScans: 100,
    },
    allowedProfiles: ['GENERAL_INVENTORY', 'PHARMACY_RETAIL'],
    features: [
      'Up to 15 team members & 2 branches',
      '2,000 active catalog SKUs',
      'FEFO batch, expiry & Schedule H1 register',
      '80mm Thermal POS & A4 GST Tax Invoices',
      'AcuBot AI Copilot (500 queries/mo)',
      'AI Invoice OCR (100 scans/mo)',
      'Multi-warehouse stock transfers'
    ]
  },
  professional: {
    id: 'professional',
    name: 'Pharma & Multi-Branch Pro',
    description: 'Complete retail + wholesale distribution, supplier CSV AP, and multi-branch scale.',
    price: {
      INR: 2499,
      USD: 79,
    },
    annualPrice: {
      INR: 24990, // 2 months free
      USD: 790,
    },
    priceMinor: {
      INR: 249900, // 2,499 INR = 249,900 paise
      USD: 7900,   // 79 USD = 7,900 cents
    },
    annualPriceMinor: {
      INR: 2499000,
      USD: 79000,
    },
    limits: {
      maxUsers: 50,
      maxItems: 15000,
      maxWarehouses: 10,
      maxStorage: 10240, // 10GB
      maxAiQueries: 5000,
      maxOcrScans: 1000,
    },
    allowedProfiles: ['GENERAL_INVENTORY', 'PHARMACY_RETAIL', 'PHARMA_WHOLESALE', 'PHARMACY_HYBRID'],
    features: [
      'Up to 50 team members & 10 branches',
      '15,000 active catalog SKUs',
      'Pharma Wholesale Trade Orders & Credit Control',
      'Supplier CSV AP Import & Cost Allocation',
      'AcuBot AI Copilot (5,000 queries/mo)',
      'AI WhatsApp 24/7 Operations Assistant',
      'Full compliance audit ledger & scheduled reports'
    ]
  },
  enterprise: {
    id: 'enterprise',
    name: 'Chain & Distributor Enterprise',
    description: 'Unlimited SKUs, branches, and multi-entity workspaces with custom SSO & priority SLA.',
    price: {
      INR: 5999,
      USD: 199,
    },
    annualPrice: {
      INR: 59990,
      USD: 1990,
    },
    priceMinor: {
      INR: 599900,
      USD: 19900,
    },
    annualPriceMinor: {
      INR: 5999000,
      USD: 199000,
    },
    limits: {
      maxUsers: -1,
      maxItems: -1,
      maxWarehouses: -1,
      maxStorage: 102400, // 100GB
      maxAiQueries: -1,
      maxOcrScans: -1,
    },
    allowedProfiles: ['GENERAL_INVENTORY', 'PHARMACY_RETAIL', 'PHARMA_WHOLESALE', 'PHARMACY_HYBRID'],
    features: [
      'Unlimited team members, branches & SKUs',
      'Multi-business workspace switcher',
      'Custom SAML 2.0 / SSO & custom domain',
      'Unlimited AI Copilot & Invoice OCR',
      'Dedicated onboarding & priority backups'
    ]
  }
};

function getPlan(planId) {
  if (!planId) return null;
  return PLANS[String(planId).toLowerCase()] || null;
}

function getAllPlans() {
  return Object.values(PLANS);
}

function getPlanPrice(planId, currency = 'INR', billingCycle = 'MONTHLY') {
  const plan = getPlan(planId);
  if (!plan) return null;
  const curr = String(currency || 'INR').toUpperCase();
  const isAnnual = String(billingCycle || 'MONTHLY').toUpperCase() === 'ANNUAL';
  const priceMap = isAnnual ? (plan.annualPrice || plan.price) : plan.price;
  const minorMap = isAnnual ? (plan.annualPriceMinor || plan.priceMinor) : plan.priceMinor;
  return {
    amount: priceMap[curr] ?? priceMap.USD,
    amountMinor: minorMap[curr] ?? minorMap.USD,
    currency: curr,
    billingCycle: isAnnual ? 'ANNUAL' : 'MONTHLY',
    durationDays: isAnnual ? 365 : 30,
  };
}

module.exports = {
  PLANS,
  getPlan,
  getAllPlans,
  getPlanPrice
};
