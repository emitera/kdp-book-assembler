import React, { createContext, useState, useContext, useEffect } from 'react';
import { TRIM_SIZES, PAPER_TYPES } from '../utils/kdpMath';
import { extractLeftmostPixelColor } from '../utils/canvasHelper';
import { supabase } from '../services/supabaseClient';
import i18n from '../i18n/i18n';

const AppContext = createContext();

export const useApp = () => {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
};

// API Endpoint configuration
const API_URL = import.meta.env.VITE_API_URL || 'http://localhost:3000';

export const AppProvider = ({ children }) => {
  // Supabase User Auth State
  const [user, setUser] = useState(null);
  const [userProfile, setUserProfile] = useState(null);
  const [isAuthLoading, setIsAuthLoading] = useState(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);

  // i18n Language & Multi-Currency State
  const [language, setLanguage] = useState(() => i18n.language || 'en');
  const [currency, setCurrency] = useState(() => localStorage.getItem('birdy_currency') || 'USD'); // 'USD' | 'EUR' | 'NIS'

  // Dynamic Base Prices (in USD)
  const [oneTimePassPriceUsd, setOneTimePassPriceUsd] = useState(9.99);
  const [monthlyProPriceUsd, setMonthlyProPriceUsd] = useState(19.99);
  const [yearlySubscriptionPriceUsd, setYearlySubscriptionPriceUsd] = useState(99.99);

  // Dynamic Payment Gateway Settings (Paddle Exclusive)
  const [paymentSettings, setPaymentSettings] = useState({
    active_gateway: 'paddle',
    paddle_environment: 'sandbox',
    paddle_client_token: '',
    paddle_price_onetime: '',
    paddle_price_monthly: '',
    paddle_price_yearly: ''
  });

  // Fetch pricing & payment settings dynamically on mount
  useEffect(() => {
    const fetchPricingAndSettings = async () => {
      try {
        const [pricingRes, paymentRes] = await Promise.all([
          fetch(`${API_URL}/api/settings`),
          fetch(`${API_URL}/api/payment-settings`)
        ]);

        if (pricingRes.ok) {
          const data = await pricingRes.json();
          if (data.one_time_pass_price_usd) setOneTimePassPriceUsd(data.one_time_pass_price_usd);
          if (data.subscription_price_usd) setMonthlyProPriceUsd(data.subscription_price_usd);
          if (data.yearly_subscription_price_usd) setYearlySubscriptionPriceUsd(data.yearly_subscription_price_usd);
        }

        if (paymentRes.ok) {
          const pData = await paymentRes.json();
          setPaymentSettings(pData);
        }
      } catch (err) {
        console.error('Failed to fetch pricing or payment settings:', err);
      }
    };
    fetchPricingAndSettings();
  }, []);

  // Exchange Rates (1 USD base)
  const EXCHANGE_RATES = {
    USD: { rate: 1.0, symbol: '$', prefix: true },
    EUR: { rate: 0.92, symbol: '€', prefix: true },
    NIS: { rate: 3.65, symbol: '₪', prefix: true }
  };

  // Price conversion and formatting helper
  const formatPrice = (usdAmount) => {
    const config = EXCHANGE_RATES[currency] || EXCHANGE_RATES.USD;
    const converted = (usdAmount * config.rate).toFixed(2);
    return config.prefix ? `${config.symbol}${converted}` : `${converted} ${config.symbol}`;
  };

  const changeCurrency = (curr) => {
    setCurrency(curr);
    localStorage.setItem('birdy_currency', curr);
  };

  // Unique Project Session ID (persists across page reloads via sessionStorage)
  const [projectId] = useState(() => {
    let id = sessionStorage.getItem('kdp_project_id');
    if (!id) {
      id = `proj_${Math.random().toString(36).substring(2, 11)}_${Date.now()}`;
      sessionStorage.setItem('kdp_project_id', id);
    }
    return id;
  });

  // KDP Project Settings State
  const [bindingType, setBindingType] = useState('paperback'); // 'paperback' | 'hardcover'
  const [coverType, setCoverType] = useState('parts'); // 'parts' | 'full'
  const [trimSizeId, setTrimSizeId] = useState(TRIM_SIZES[0].id);
  const [customWidth, setCustomWidth] = useState(6.0);
  const [customHeight, setCustomHeight] = useState(9.0);
  const [paperTypeId, setPaperTypeId] = useState(PAPER_TYPES[0].id);
  const [hasBleed, setHasBleed] = useState(true);
  const [orientation, setOrientation] = useState('portrait'); // 'portrait' | 'landscape'
  const [isSingleSided, setIsSingleSided] = useState(false);
  const [addBlankAtStart, setAddBlankAtStart] = useState(false);
  const [unit, setUnit] = useState('in'); // 'in' | 'px'
  
  // File Upload State
  const [frontCover, setFrontCover] = useState(null); // File & preview URL
  const [backCover, setBackCover] = useState(null);   // File & preview URL
  const [fullCover, setFullCover] = useState(null);   // File & preview URL
  const [interiorPages, setInteriorPages] = useState([]); // Array of { id, file, preview }
  
  // Custom Spine Configurations
  const [spineColor, setSpineColor] = useState('#FFFFFF');
  const [spineText, setSpineText] = useState('');
  const [spineTextColor, setSpineTextColor] = useState('#000000');
  const [spineTextDirection, setSpineTextDirection] = useState('top-to-bottom'); // 'top-to-bottom' | 'bottom-to-top'
  const [spineImage, setSpineImage] = useState(null); // File & preview URL

  // Anti-piracy / Billing State (derived strictly from server-verified Supabase profile)
  const [checkoutStatus, setCheckoutStatus] = useState('idle'); // 'idle' | 'pending' | 'error'

  // Enforce KDP rules and cascading properties dependencies
  useEffect(() => {
    if (bindingType === 'hardcover') {
      // 1. Enforce allowed hardcover trim sizes
      const allowedHardcoverSizes = ['5.5x8.5', '6x9', '6.14x9.21', '7x10', '8.25x11'];
      if (!allowedHardcoverSizes.includes(trimSizeId)) {
        setTrimSizeId('6x9');
      }
      
      // 2. Enforce allowed hardcover print types
      // Hardcover only allows Premium Color (prem_color) or B&W (white_bw / cream_bw)
      if (paperTypeId === 'std_color') {
        setPaperTypeId('prem_color');
      }
      
      // 3. Enforce allowed hardcover B&W paper colors
      // Hardcover B&W only allows White (white_bw) or Cream (cream_bw)
      if (paperTypeId === 'groundwood_bw') {
        setPaperTypeId('white_bw');
      }
    }
  }, [bindingType, trimSizeId, paperTypeId]);

  // Retrieve current active config objects
  const baseTrimSize = TRIM_SIZES.find(t => t.id === trimSizeId) || TRIM_SIZES[0];
  const isLandscape = orientation === 'landscape';
  const activeTrimSize = trimSizeId === 'custom' ? {
    id: 'custom',
    name: `Custom (${customWidth}" x ${customHeight}")`,
    width: isLandscape ? customHeight : customWidth,
    height: isLandscape ? customWidth : customHeight
  } : {
    ...baseTrimSize,
    width: isLandscape ? baseTrimSize.height : baseTrimSize.width,
    height: isLandscape ? baseTrimSize.width : baseTrimSize.height,
    name: isLandscape 
      ? `${baseTrimSize.height}" x ${baseTrimSize.width}"` 
      : baseTrimSize.name
  };
  const activePaperType = PAPER_TYPES.find(p => p.id === paperTypeId) || PAPER_TYPES[0];

  // Derive Pro / Demo status strictly from verified Supabase userProfile (never from localStorage)
  const isSubscriptionActive = Boolean(
    userProfile &&
    ['monthly', 'yearly', 'pro'].includes(userProfile.subscription_status) &&
    (!userProfile.subscription_expires_at || new Date(userProfile.subscription_expires_at) > new Date())
  );

  const hasUnlimitedPro = Boolean(
    user &&
    userProfile && (
      userProfile.role === 'admin' ||
      userProfile.is_lifetime_free === true ||
      userProfile.has_lifetime_access === true ||
      userProfile.subscription_status === 'lifetime' ||
      isSubscriptionActive
    )
  );

  const hasGenerationCredits = Boolean(user && (userProfile?.generation_credits || 0) > 0);
  const isDemoMode = !hasUnlimitedPro && !hasGenerationCredits;

  // Fetch profile details from Supabase
  const fetchUserProfile = async (currentUser) => {
    if (!currentUser) {
      setUserProfile(null);
      setIsAuthLoading(false);
      return null;
    }
    try {
      const { data: profile } = await supabase
        .from('profiles')
        .select('*')
        .eq('id', currentUser.id)
        .single();
      if (profile) {
        setUserProfile(profile);
        return profile;
      }
    } catch (err) {
      console.error('Error fetching user profile:', err);
    } finally {
      setIsAuthLoading(false);
    }
    return null;
  };

  // Listen to Supabase Auth State Changes
  useEffect(() => {
    let isSubscribed = true;

    const handleAuth = async (currentUser) => {
      if (!isSubscribed) return;
      setUser(currentUser);
      if (currentUser) {
        await fetchUserProfile(currentUser);
      } else {
        setUserProfile(null);
        if (isSubscribed) setIsAuthLoading(false);
      }
    };

    supabase.auth.getSession().then(({ data: { session } }) => {
      handleAuth(session?.user ?? null);
    });

    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      handleAuth(session?.user ?? null);
    });

    return () => {
      isSubscribed = false;
      subscription.unsubscribe();
    };
  }, []);

  // Sync i18n Language Changes
  const changeLanguage = (lng) => {
    i18n.changeLanguage(lng);
    setLanguage(lng);
  };

  // Clear legacy unverified localStorage token if present
  useEffect(() => {
    try {
      localStorage.removeItem('kdp_pro_token');
    } catch {
      // Ignore storage errors
    }
  }, []);

  // Handle URL redirect query parameters after successful payment (re-fetch verified profile from DB)
  useEffect(() => {
    const urlParams = new URLSearchParams(window.location.search);
    const paymentStatus = urlParams.get('payment');

    if (paymentStatus === 'success') {
      window.history.replaceState({}, document.title, window.location.pathname);

      const refreshAfterPayment = async () => {
        setCheckoutStatus('pending');
        try {
          const { data: { session } } = await supabase.auth.getSession();
          if (session?.user) {
            await fetchUserProfile(session.user);
          }
          setCheckoutStatus('idle');
        } catch (err) {
          console.error('Failed to refresh profile after payment:', err);
          setCheckoutStatus('error');
        }
      };

      refreshAfterPayment();
    }
  }, []);

  // Server-side entitlement check and atomic credit consumption before full PDF export
  const consumeGenerationCredit = async () => {
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.access_token) {
        return { ok: false, error: 'Please sign in to export in Pro mode.' };
      }

      const res = await fetch(`${API_URL}/api/user/consume-credit`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session.access_token}`
        }
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.authorized) {
        return { ok: false, error: data.error || 'Active Pro subscription or generation credit required.' };
      }

      if (!data.unlimited && typeof data.remainingCredits === 'number') {
        setUserProfile(prev => prev ? { ...prev, generation_credits: data.remainingCredits } : prev);
      }

      return { ok: true, unlimited: Boolean(data.unlimited), remainingCredits: data.remainingCredits };
    } catch (err) {
      console.error('Entitlement check error:', err);
      return { ok: false, error: 'Unable to verify subscription status with server.' };
    }
  };

  // Clean up Blob URLs when files are removed or updated
  const revokeFilePreview = (fileState) => {
    if (fileState?.preview) {
      URL.revokeObjectURL(fileState.preview);
    }
  };

  const handleSetFrontCover = async (file) => {
    if (!file) {
      revokeFilePreview(frontCover);
      setFrontCover(null);
      return;
    }
    
    const previewUrl = URL.createObjectURL(file);
    const newCover = { 
      file, 
      preview: previewUrl,
      xOffset: 0,
      yOffset: 0,
      xScale: 1.0,
      yScale: 1.0,
      fitMode: 'contain',
      transform: {
        xOffset: 0,
        yOffset: 0,
        xScale: 1.0,
        yScale: 1.0,
        fitMode: 'contain'
      }
    };
    
    revokeFilePreview(frontCover);
    setFrontCover(newCover);

    try {
      const extractedColor = await extractLeftmostPixelColor(file);
      setSpineColor(extractedColor);
    } catch (err) {
      console.error('Spine color extraction failed:', err);
      setSpineColor('#FFFFFF'); // Fallback
    }
  };

  const handleSetBackCover = (file) => {
    if (!file) {
      revokeFilePreview(backCover);
      setBackCover(null);
      return;
    }

    const previewUrl = URL.createObjectURL(file);
    revokeFilePreview(backCover);
    setBackCover({ 
      file, 
      preview: previewUrl,
      xOffset: 0,
      yOffset: 0,
      xScale: 1.0,
      yScale: 1.0,
      fitMode: 'contain',
      transform: {
        xOffset: 0,
        yOffset: 0,
        xScale: 1.0,
        yScale: 1.0,
        fitMode: 'contain'
      }
    });
  };

  const handleSetSpineImage = (file) => {
    if (!file) {
      revokeFilePreview(spineImage);
      setSpineImage(null);
      return;
    }

    const previewUrl = URL.createObjectURL(file);
    revokeFilePreview(spineImage);
    setSpineImage({ 
      file, 
      preview: previewUrl,
      xOffset: 0,
      yOffset: 0,
      xScale: 1.0,
      yScale: 1.0,
      fitMode: 'contain',
      transform: {
        xOffset: 0,
        yOffset: 0,
        xScale: 1.0,
        yScale: 1.0,
        fitMode: 'contain'
      }
    });
  };

  const handleSetInteriorPages = (fileList) => {
    interiorPages.forEach(p => revokeFilePreview(p));
    
    if (!fileList || fileList.length === 0) {
      setInteriorPages([]);
      return;
    }

    const pages = Array.from(fileList).map((file, idx) => ({
      id: `${Date.now()}-${idx}-${file.name}`,
      file,
      preview: URL.createObjectURL(file),
      xOffset: 0,
      yOffset: 0,
      xScale: 1.0,
      yScale: 1.0,
      fitMode: 'contain',
      transform: {
        xOffset: 0,
        yOffset: 0,
        xScale: 1.0,
        yScale: 1.0,
        fitMode: 'contain'
      }
    }));

    setInteriorPages(pages);
  };

  const updateFrontCoverTransform = (updates) => {
    setFrontCover(prev => {
      if (!prev) return null;
      const next = { ...prev, ...updates };
      next.transform = {
        xScale: next.xScale ?? 1.0,
        yScale: next.yScale ?? 1.0,
        xOffset: next.xOffset ?? 0,
        yOffset: next.yOffset ?? 0,
        fitMode: next.fitMode || 'contain'
      };
      return next;
    });
  };

  const updateBackCoverTransform = (updates) => {
    setBackCover(prev => {
      if (!prev) return null;
      const next = { ...prev, ...updates };
      next.transform = {
        xScale: next.xScale ?? 1.0,
        yScale: next.yScale ?? 1.0,
        xOffset: next.xOffset ?? 0,
        yOffset: next.yOffset ?? 0,
        fitMode: next.fitMode || 'contain'
      };
      return next;
    });
  };

  const updateFullCoverTransform = (updates) => {
    setFullCover(prev => {
      if (!prev) return null;
      const next = { ...prev, ...updates };
      next.transform = {
        xScale: next.xScale ?? 1.0,
        yScale: next.yScale ?? 1.0,
        xOffset: next.xOffset ?? 0,
        yOffset: next.yOffset ?? 0,
        fitMode: next.fitMode || 'contain'
      };
      return next;
    });
  };

  const handleSetFullCover = (file) => {
    if (!file) {
      revokeFilePreview(fullCover);
      setFullCover(null);
      return;
    }
    const previewUrl = URL.createObjectURL(file);
    revokeFilePreview(fullCover);
    setFullCover({
      file,
      preview: previewUrl,
      xOffset: 0,
      yOffset: 0,
      xScale: 1.0,
      yScale: 1.0,
      fitMode: 'contain',
      transform: {
        xOffset: 0,
        yOffset: 0,
        xScale: 1.0,
        yScale: 1.0,
        fitMode: 'contain'
      }
    });
  };

  const updateSpineImageTransform = (updates) => {
    setSpineImage(prev => {
      if (!prev) return null;
      const next = { ...prev, ...updates };
      next.transform = {
        xScale: next.xScale ?? 1.0,
        yScale: next.yScale ?? 1.0,
        xOffset: next.xOffset ?? 0,
        yOffset: next.yOffset ?? 0,
        fitMode: next.fitMode || 'contain'
      };
      return next;
    });
  };

  const updatePageTransform = (pageId, updates) => {
    setInteriorPages(prev => prev.map(p => {
      if (p.id !== pageId) return p;
      const next = { ...p, ...updates };
      next.transform = {
        xScale: next.xScale ?? 1.0,
        yScale: next.yScale ?? 1.0,
        xOffset: next.xOffset ?? 0,
        yOffset: next.yOffset ?? 0,
        fitMode: next.fitMode || 'contain'
      };
      return next;
    }));
  };

  const handleClearAll = () => {
    revokeFilePreview(frontCover);
    revokeFilePreview(backCover);
    revokeFilePreview(fullCover);
    revokeFilePreview(spineImage);
    interiorPages.forEach(p => revokeFilePreview(p));

    setFrontCover(null);
    setBackCover(null);
    setFullCover(null);
    setSpineImage(null);
    setInteriorPages([]);
    setSpineText('');
    setSpineColor('#FFFFFF');
    setSpineTextColor('#000000');
    setSpineTextDirection('top-to-bottom');
    setBindingType('paperback');
    setCoverType('parts');
  };

  const handlePurchaseProjectPass = async (email, provider = 'paddle', planType = 'one_time') => {
    try {
      setCheckoutStatus('pending');
      let normalizedType = 'project_pass';
      if (planType === 'subscription') {
        normalizedType = 'subscription_monthly';
      } else if (planType === 'yearly') {
        normalizedType = 'subscription_yearly';
      }

      const headers = { 'Content-Type': 'application/json' };
      const { data: { session } } = await supabase.auth.getSession();
      if (session?.access_token) {
        headers['Authorization'] = `Bearer ${session.access_token}`;
      }

      const response = await fetch(`${API_URL}/api/create-checkout`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email,
          projectId,
          type: normalizedType,
          provider: 'paddle'
        })
      });

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error(errData.error || 'Checkout API call failed');
      }

      const data = await response.json();
      if (data.checkoutUrl) {
        window.location.href = data.checkoutUrl;
      } else {
        throw new Error('No checkout URL returned from API');
      }
    } catch (err) {
      console.error('Purchase initiation failed:', err);
      setCheckoutStatus('error');
    }
  };

  const handleSignOut = async () => {
    await supabase.auth.signOut();
    setUser(null);
  };

  const value = {
    // Auth State
    user,
    setUser,
    userProfile,
    isAuthLoading,
    fetchUserProfile,
    isAuthModalOpen,
    setIsAuthModalOpen,
    signOut: handleSignOut,

    // Payment Settings & Gateway
    paymentSettings,
    setPaymentSettings,
    activeGateway: paymentSettings?.active_gateway || 'paddle',

    // i18n & Currency
    language,
    changeLanguage,
    currency,
    changeCurrency,
    formatPrice,
    oneTimePassPriceUsd,
    setOneTimePassPriceUsd,
    monthlyProPriceUsd,
    setMonthlyProPriceUsd,
    yearlySubscriptionPriceUsd,
    setYearlySubscriptionPriceUsd,

    // State
    projectId,
    bindingType,
    setBindingType,
    coverType,
    setCoverType,
    trimSizeId,
    setTrimSizeId,
    customWidth,
    setCustomWidth,
    customHeight,
    setCustomHeight,
    paperTypeId,
    setPaperTypeId,
    hasBleed,
    setHasBleed,
    orientation,
    setOrientation,
    isSingleSided,
    setIsSingleSided,
    addBlankAtStart,
    setAddBlankAtStart,
    unit,
    setUnit,
    frontCover,
    backCover,
    fullCover,
    spineImage,
    interiorPages,
    spineColor,
    setSpineColor,
    spineText,
    setSpineText,
    spineTextColor,
    setSpineTextColor,
    spineTextDirection,
    setSpineTextDirection,
    checkoutStatus,
    
    // Derived
    activeTrimSize,
    activePaperType,
    hasUnlimitedPro,
    hasGenerationCredits,
    isDemoMode,
    
    // Actions
    consumeGenerationCredit,
    setFrontCover: handleSetFrontCover,
    setBackCover: handleSetBackCover,
    setFullCover: handleSetFullCover,
    setSpineImage: handleSetSpineImage,
    setInteriorPages: handleSetInteriorPages,
    updateFrontCoverTransform,
    updateBackCoverTransform,
    updateFullCoverTransform,
    updateSpineImageTransform,
    updatePageTransform,
    clearAll: handleClearAll,
    purchaseProjectPass: handlePurchaseProjectPass
  };

  return (
    <AppContext.Provider value={value}>
      {children}
    </AppContext.Provider>
  );
};
