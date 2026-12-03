import { useState, useEffect, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { toast } from 'sonner';
import { REGION_CACHE_INVALIDATE_EVENT } from '@/lib/regional-document-isolation';

export interface FAQCategory {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  icon: string | null;
  display_order: number;
  is_active: boolean;
  region: 'USA' | 'Nigeria' | (string & {}) | 'all';
  created_at: string;
  updated_at: string;
}

export interface FAQItem {
  id: string;
  category_id: string;
  question: string;
  answer: string;
  display_order: number;
  is_active: boolean;
  is_public: boolean;
  region: 'USA' | 'Nigeria' | (string & {}) | 'all';
  created_at: string;
  updated_at: string;
  category?: FAQCategory;
}

export interface PolicyVersion {
  id: string;
  policy_type: 'terms' | 'privacy';
  version: string;
  region: 'USA' | 'Nigeria' | (string & {});
  title: string;
  content: string;
  summary: string | null;
  effective_date: string;
  is_active: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PolicyAcceptance {
  id: string;
  user_id: string;
  policy_version_id: string;
  policy_type: 'terms' | 'privacy';
  accepted_at: string;
  ip_address: string | null;
  user_agent: string | null;
  region: 'USA' | 'Nigeria' | (string & {}) | null;
}

export function useFAQ(
  regionFilter?: 'USA' | 'Nigeria' | (string & {}) | 'all',
  options?: { includeAllRegionsForAdmin?: boolean },
) {
  const [categories, setCategories] = useState<FAQCategory[]>([]);
  const [items, setItems] = useState<FAQItem[]>([]);
  const [loading, setLoading] = useState(true);

  const normalizedFilter = String(regionFilter ?? '').trim();
  const allowAll = Boolean(options?.includeAllRegionsForAdmin && normalizedFilter === 'all');

  const fetchFAQ = useCallback(async () => {
    // Fail closed if no valid region is resolved and caller is not an explicit multi-region admin
    if (!allowAll && (!normalizedFilter || normalizedFilter === 'all')) {
      setCategories([]);
      setItems([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      // Fetch categories scoped to authorized region (+ explicitly approved global 'all')
      let categoryQuery = supabase
        .from('faq_categories')
        .select('*')
        .order('display_order');

      if (!allowAll) {
        categoryQuery = categoryQuery.or(`region.eq.${normalizedFilter},region.eq.all`);
      }

      const { data: categoriesData, error: categoriesError } = await categoryQuery;
      if (categoriesError) throw categoriesError;

      // Fetch items scoped to authorized region (+ explicitly approved global 'all')
      let itemsQuery = supabase
        .from('faq_items')
        .select('*, category:faq_categories(*)')
        .order('display_order');

      if (!allowAll) {
        itemsQuery = itemsQuery.or(`region.eq.${normalizedFilter},region.eq.all`);
      }

      const { data: itemsData, error: itemsError } = await itemsQuery;
      if (itemsError) throw itemsError;

      // Defense-in-depth client-side guard: fail closed on unclassified (null/empty) or foreign rows
      const matchesAllowed = (rowRegion: string | null | undefined) => {
        if (allowAll) return true;
        const val = String(rowRegion ?? '').trim().toLowerCase();
        if (!val) return false;
        return val === normalizedFilter.toLowerCase() || val === 'all' || val === 'global';
      };

      setCategories(((categoriesData as FAQCategory[]) || []).filter((c) => matchesAllowed(c.region)));
      setItems(((itemsData as FAQItem[]) || []).filter((i) => matchesAllowed(i.region)));
    } catch (error) {
      console.error('Error fetching FAQ:', error);
      toast.error('Failed to load FAQ');
    } finally {
      setLoading(false);
    }
  }, [normalizedFilter, allowAll]);

  useEffect(() => {
    fetchFAQ();
  }, [fetchFAQ]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onInvalidate = () => {
      setCategories([]);
      setItems([]);
    };
    window.addEventListener(REGION_CACHE_INVALIDATE_EVENT, onInvalidate);
    return () => window.removeEventListener(REGION_CACHE_INVALIDATE_EVENT, onInvalidate);
  }, []);

  // Admin functions
  const createCategory = async (category: Partial<FAQCategory>) => {
    const { data, error } = await supabase
      .from('faq_categories')
      .insert([category as any])
      .select()
      .single();
    
    if (error) {
      toast.error('Failed to create category');
      throw error;
    }
    
    toast.success('Category created');
    await fetchFAQ();
    return data;
  };

  const updateCategory = async (id: string, updates: Partial<FAQCategory>) => {
    const { error } = await supabase
      .from('faq_categories')
      .update(updates)
      .eq('id', id);
    
    if (error) {
      toast.error('Failed to update category');
      throw error;
    }
    
    toast.success('Category updated');
    await fetchFAQ();
  };

  const deleteCategory = async (id: string) => {
    const { error } = await supabase
      .from('faq_categories')
      .delete()
      .eq('id', id);
    
    if (error) {
      toast.error('Failed to delete category');
      throw error;
    }
    
    toast.success('Category deleted');
    await fetchFAQ();
  };

  const createItem = async (item: Partial<FAQItem>) => {
    const { data, error } = await supabase
      .from('faq_items')
      .insert([item as any])
      .select()
      .single();
    
    if (error) {
      toast.error('Failed to create FAQ item');
      throw error;
    }
    
    toast.success('FAQ item created');
    await fetchFAQ();
    return data;
  };

  const updateItem = async (id: string, updates: Partial<FAQItem>) => {
    const { error } = await supabase
      .from('faq_items')
      .update(updates)
      .eq('id', id);
    
    if (error) {
      toast.error('Failed to update FAQ item');
      throw error;
    }
    
    toast.success('FAQ item updated');
    await fetchFAQ();
  };

  const deleteItem = async (id: string) => {
    const { error } = await supabase
      .from('faq_items')
      .delete()
      .eq('id', id);
    
    if (error) {
      toast.error('Failed to delete FAQ item');
      throw error;
    }
    
    toast.success('FAQ item deleted');
    await fetchFAQ();
  };

  return {
    categories,
    items,
    loading,
    fetchFAQ,
    createCategory,
    updateCategory,
    deleteCategory,
    createItem,
    updateItem,
    deleteItem,
  };
}

export function usePolicyVersions(
  regionFilter?: 'USA' | 'Nigeria' | (string & {}),
  options?: { includeAllRegionsForAdmin?: boolean },
) {
  const [policies, setPolicies] = useState<PolicyVersion[]>([]);
  const [loading, setLoading] = useState(true);

  const normalizedFilter = String(regionFilter ?? '').trim();
  const includeAll = Boolean(options?.includeAllRegionsForAdmin);

  const fetchPolicies = useCallback(async () => {
    // Non-admin callers MUST supply a resolved region; never fetch foreign policies into browser state.
    if (!includeAll && !normalizedFilter) {
      setPolicies([]);
      setLoading(false);
      return;
    }

    setLoading(true);
    try {
      let query = supabase
        .from('policy_versions')
        .select('*')
        .order('effective_date', { ascending: false });

      if (!includeAll) {
        query = query.eq('region', normalizedFilter).eq('is_active', true);
      }

      const { data, error } = await query;

      if (error) throw error;
      const rows = (data as PolicyVersion[]) || [];
      setPolicies(
        includeAll
          ? rows
          : rows.filter(
              (p) =>
                p.is_active &&
                String(p.region ?? '').trim().toLowerCase() === normalizedFilter.toLowerCase(),
            ),
      );
    } catch (error) {
      console.error('Error fetching policies:', error);
      toast.error('Failed to load policies');
    } finally {
      setLoading(false);
    }
  }, [normalizedFilter, includeAll]);

  useEffect(() => {
    fetchPolicies();
  }, [fetchPolicies]);

  useEffect(() => {
    if (typeof window === 'undefined' || includeAll) return;
    const onInvalidate = () => {
      setPolicies([]);
    };
    window.addEventListener(REGION_CACHE_INVALIDATE_EVENT, onInvalidate);
    return () => window.removeEventListener(REGION_CACHE_INVALIDATE_EVENT, onInvalidate);
  }, [includeAll]);

  const getActivePolicy = (type: 'terms' | 'privacy', region: 'USA' | 'Nigeria' | (string & {})) => {
    const target = String(region ?? '').trim().toLowerCase();
    if (!target) return undefined;
    return policies.find(
      (p) =>
        p.policy_type === type &&
        String(p.region ?? '').trim().toLowerCase() === target &&
        p.is_active,
    );
  };

  const createPolicy = async (policy: Partial<PolicyVersion>) => {
    const { data, error } = await supabase
      .from('policy_versions')
      .insert([policy as any])
      .select()
      .single();
    
    if (error) {
      toast.error('Failed to create policy version');
      throw error;
    }
    
    toast.success('Policy version created');
    await fetchPolicies();
    return data;
  };

  const updatePolicy = async (id: string, updates: Partial<PolicyVersion>) => {
    const { error } = await supabase
      .from('policy_versions')
      .update(updates)
      .eq('id', id);
    
    if (error) {
      toast.error('Failed to update policy');
      throw error;
    }
    
    toast.success('Policy updated');
    await fetchPolicies();
  };

  const activatePolicy = async (id: string, type: 'terms' | 'privacy', region: 'USA' | 'Nigeria' | (string & {})) => {
    // Deactivate other versions of same type and region
    await supabase
      .from('policy_versions')
      .update({ is_active: false })
      .eq('policy_type', type)
      .eq('region', region);
    
    // Activate selected version
    const { error } = await supabase
      .from('policy_versions')
      .update({ is_active: true })
      .eq('id', id);
    
    if (error) {
      toast.error('Failed to activate policy');
      throw error;
    }
    
    toast.success('Policy activated');
    await fetchPolicies();
  };

  return {
    policies,
    loading,
    fetchPolicies,
    getActivePolicy,
    createPolicy,
    updatePolicy,
    activatePolicy,
  };
}

export function usePolicyAcceptance(userId?: string) {
  const [acceptances, setAcceptances] = useState<PolicyAcceptance[]>([]);
  const [loading, setLoading] = useState(true);

  const fetchAcceptances = useCallback(async () => {
    if (!userId) {
      setLoading(false);
      return;
    }
    
    setLoading(true);
    try {
      const { data, error } = await supabase
        .from('policy_acceptances')
        .select('*')
        .eq('user_id', userId);
      
      if (error) throw error;
      setAcceptances(data as PolicyAcceptance[] || []);
    } catch (error) {
      console.error('Error fetching acceptances:', error);
    } finally {
      setLoading(false);
    }
  }, [userId]);

  useEffect(() => {
    fetchAcceptances();
  }, [fetchAcceptances]);

  const hasAcceptedPolicy = (policyVersionId: string) => {
    return acceptances.some(a => a.policy_version_id === policyVersionId);
  };

  const acceptPolicy = async (policyVersionId: string, policyType: 'terms' | 'privacy', region: 'USA' | 'Nigeria' | (string & {})) => {
    if (!userId) {
      toast.error('You must be logged in to accept policies');
      return;
    }

    const { error } = await supabase
      .from('policy_acceptances')
      .insert({
        user_id: userId,
        policy_version_id: policyVersionId,
        policy_type: policyType,
        region,
        user_agent: navigator.userAgent,
      });
    
    if (error) {
      if (error.code === '23505') {
        // Already accepted
        return;
      }
      toast.error('Failed to record policy acceptance');
      throw error;
    }
    
    await fetchAcceptances();
  };

  return {
    acceptances,
    loading,
    hasAcceptedPolicy,
    acceptPolicy,
    fetchAcceptances,
  };
}
