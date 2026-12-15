import React, { createContext, useContext, useEffect, useState } from 'react';
import { supabase, type AppUser as SupabaseUser, type AppSession as Session, signIn, signUp, signOut, getCurrentUser } from '../services/supabase';
import { User } from '../types';
import { setUser as setSentryUser } from '../sentry';
import { appConfig } from '../config/env';
import { AuthResponse, SignInData, SignUpData, SessionInfo, UserProfile } from '../types/auth';

interface AuthContextType {
  user: User | null;
  supabaseUser: SupabaseUser | null;
  loading: boolean;
  sessionInfo: SessionInfo | null;
  signIn: (email: string, password: string) => Promise<AuthResponse<SignInData>>;
  signUp: (email: string, password: string, fullName?: string) => Promise<AuthResponse<SignUpData>>;
  signOut: () => Promise<void>;
  updateProfile: (updates: Partial<User>) => Promise<AuthResponse<UserProfile>>;
  resendVerificationEmail: () => Promise<AuthResponse<void>>;
  refreshSession: () => Promise<AuthResponse<void>>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  // Use environment configuration for auth bypass
  const bypassAuth = appConfig.bypassAuth;

  // SECURITY: Generate demo user dynamically instead of hardcoding real email addresses
  const getDemoUser = (): User => ({
    id: '00000000-0000-0000-0000-000000000001',
    email: 'demo@ai-bod.local',
    full_name: 'Demo User',
    subscription_tier: 'founder',
    trial_start_date: new Date().toISOString(),
    trial_end_date: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString(),
    is_trial_active: true,
    email_verified: true,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  const [user, setUser] = useState<User | null>(bypassAuth ? getDemoUser() : null);
  const [supabaseUser, setSupabaseUser] = useState<SupabaseUser | null>(null);
  const [loading, setLoading] = useState(bypassAuth ? false : true);
  const [sessionInfo, setSessionInfo] = useState<SessionInfo | null>(null);

  // Update Sentry user context whenever user changes
  useEffect(() => {
    if (user) {
      setSentryUser({
        id: user.id,
        email: user.email,
        username: user.full_name || undefined,
      });
    } else {
      setSentryUser(null);
    }
  }, [user]);

  useEffect(() => {
    // Skip auth initialization if bypass is enabled OR if no Supabase configuration
    const hasSupabaseConfig = appConfig.hasSupabase;

    if (bypassAuth || !hasSupabaseConfig) {
      console.log('🔓 Auth bypass enabled or no Supabase config - skipping initialization');
      setLoading(false);
      return;
    }

    console.log('🔐 Initializing authentication...');

    // Check active sessions - let onAuthStateChange handle the heavy lifting
    const initAuth = async () => {
      try {
        const { user: currentUser, error } = await getCurrentUser();

        if (error) {
          console.error('❌ Auth initialization error:', error.message);
          // Don't setLoading(false) here - let onAuthStateChange handle it
          return;
        }

        if (currentUser) {
          console.log('✅ Session found on page load, user:', currentUser.email);
          setSupabaseUser(currentUser);
          await fetchUserProfile(currentUser.id);
        } else {
          console.log('ℹ️  No active session found on page load');
          setLoading(false);
        }
      } catch (err: any) {
        console.error('❌ Auth initialization failed:', err?.message || err);
        // Don't setLoading(false) here - let onAuthStateChange handle auth state
      }
    };

    initAuth();

    // Listen for changes on auth state
    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange(async (event, session) => {
      console.log('🔄 Auth state changed:', event);
      setSupabaseUser(session?.user ?? null);

      if (session?.user) {
        await fetchUserProfile(session.user.id);
      } else {
        setUser(null);
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, [bypassAuth]);

  const fetchUserProfile = async (userId: string) => {
    try {
      console.log('👤 Fetching user profile for:', userId);

      // Add timeout protection for the entire profile fetch (increased to 10s for page refreshes)
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Profile fetch timeout')), 10000)
      );

      const fetchPromise = (async () => {
        // Wait a moment for the database trigger to create the profile
        // (the trigger runs AFTER INSERT on auth.users)
        let retries = 3;
        let data = null;
        let error = null;

        while (retries > 0) {
          const result = await supabase.from('users').select('*').eq('id', userId).single();
          data = result.data;
          error = result.error;

          if (!error && data) {
            break;
          }

          if (error?.code === 'PGRST116') {
            // Profile doesn't exist yet, wait and retry
            console.log(`⏳ Profile not found, retrying... (${retries} attempts left)`);
            await new Promise(resolve => setTimeout(resolve, 500));
            retries--;
          } else {
            // Different error, don't retry
            break;
          }
        }

        return { data, error };
      })();

      const { data, error } = (await Promise.race([fetchPromise, timeoutPromise])) as any;

      if (error) {
        console.error('❌ Error fetching user profile:', error);
        setLoading(false);
        return;
      }

      if (!data) {
        console.error('❌ User profile not found after retries');
        setLoading(false);
        return;
      }

      console.log('✅ User profile loaded');
      setUser(data);
    } catch (error: any) {
      console.error('❌ Exception in fetchUserProfile:', error?.message || error);
      setLoading(false);
    }
  };

  // Calculate session info from current session
  const calculateSessionInfo = (session: Session | null): SessionInfo => {
    if (!session) {
      return {
        isValid: false,
        expiresAt: null,
        expiresIn: null,
        needsRefresh: false,
      };
    }

    const expiresAt = session.expires_at ? session.expires_at * 1000 : null;
    const now = Date.now();
    const expiresIn = expiresAt ? Math.floor((expiresAt - now) / 1000) : null;
    const needsRefresh = expiresIn !== null && expiresIn < 300; // Refresh if < 5 minutes

    return {
      isValid: expiresIn !== null && expiresIn > 0,
      expiresAt,
      expiresIn,
      needsRefresh,
    };
  };

  const handleSignIn = async (
    email: string,
    password: string
  ): Promise<AuthResponse<SignInData>> => {
    const result = await signIn(email, password);

    // Fetch user profile from database
    if (!result.error && result.data?.user) {
      setSupabaseUser(result.data.user as any);

      // Fetch the full user profile from the database
      await fetchUserProfile(result.data.user.id);

      // Update session info
      if (result.data.session) {
        setSessionInfo(calculateSessionInfo(result.data.session));
      }
    }

    return result;
  };

  const handleSignUp = async (
    email: string,
    password: string,
    fullName?: string
  ): Promise<AuthResponse<SignUpData>> => {
    const result = await signUp(email, password, fullName);

    // Note: For signup, user profile will be created by database trigger
    // We don't set the user here because they need to verify their email first
    // The user will be loaded via fetchUserProfile after email verification

    return result;
  };

  const handleSignOut = async () => {
    await signOut();
    setUser(null);
    setSupabaseUser(null);
    setSessionInfo(null);
  };

  const updateProfile = async (updates: Partial<User>): Promise<AuthResponse<UserProfile>> => {
    if (!user) {
      return {
        data: null,
        error: { message: 'No user logged in', code: 'no_user' },
      };
    }

    const { data, error } = await supabase
      .from('users')
      .update(updates)
      .eq('id', user.id)
      .select()
      .single();

    if (!error && data) {
      setUser(data);
      return { data, error: null };
    }

    return {
      data: null,
      error: error ? { message: error.message } : { message: 'Update failed' },
    };
  };

  const handleResendVerificationEmail = async (): Promise<AuthResponse<void>> => {
    if (!supabaseUser?.email) {
      return {
        data: null,
        error: { message: 'No user email found', code: 'no_email' },
      };
    }

    try {
      const { error } = await supabase.auth.resend({
        type: 'signup',
        email: supabaseUser.email,
      });

      if (error) {
        console.error('Error resending verification email:', error);
        return { data: null, error: { message: error.message } };
      }

      console.log('✅ Verification email resent successfully');
      return { data: null, error: null };
    } catch (err: any) {
      console.error('Exception resending verification email:', err);
      return {
        data: null,
        error: { message: err.message || 'Failed to resend verification email' },
      };
    }
  };

  const handleRefreshSession = async (): Promise<AuthResponse<void>> => {
    try {
      const { data, error } = await supabase.auth.refreshSession();

      if (error) {
        console.error('Error refreshing session:', error);
        return { data: null, error: { message: error.message } };
      }

      if (data.session) {
        setSessionInfo(calculateSessionInfo(data.session));
      }

      console.log('✅ Session refreshed successfully');
      return { data: null, error: null };
    } catch (err: any) {
      console.error('Exception refreshing session:', err);
      return {
        data: null,
        error: { message: err.message || 'Failed to refresh session' },
      };
    }
  };

  // Monitor session and auto-refresh if needed
  useEffect(() => {
    if (!sessionInfo || bypassAuth) return;

    // Check session every minute
    const interval = setInterval(async () => {
      const { data } = await supabase.auth.getSession();
      if (data.session) {
        const info = calculateSessionInfo(data.session);
        setSessionInfo(info);

        // Auto-refresh if needed
        if (info.needsRefresh) {
          console.log('⚠️ Session expiring soon, auto-refreshing...');
          await handleRefreshSession();
        }
      }
    }, 60000); // Check every minute

    return () => clearInterval(interval);
  }, [sessionInfo, bypassAuth]);

  const value = {
    user,
    supabaseUser,
    loading,
    sessionInfo,
    signIn: handleSignIn,
    signUp: handleSignUp,
    signOut: handleSignOut,
    updateProfile,
    resendVerificationEmail: handleResendVerificationEmail,
    refreshSession: handleRefreshSession,
  };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};
