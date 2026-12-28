import { useState, useEffect, startTransition } from 'react';
import { useLocation, Link } from 'wouter';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { AlertCircle, Lock, Mail, Shield, KeyRound, Loader2 } from 'lucide-react';
import {
  apiRequest,
  ApiError,
  queryClient,
  clearCsrfTokenCache,
  setCsrfTokenCache,
} from '@/lib/queryClient';
import { getUserFriendlyErrorMessage } from '@/lib/errorFormatter';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/hooks/useAuth';
import { sanitizeSingleLineInput } from '@/lib/inputSanitization';

const loginSchema = z.object({
  identifier: z.string().min(1, 'Email or username is required'),
  password: z.string().min(1, 'Password is required'),
});

const mfaVerificationSchema = z.object({
  code: z.string().min(1, 'Verification code is required'),
});

type LoginForm = z.infer<typeof loginSchema>;
type MfaVerificationForm = z.infer<typeof mfaVerificationSchema>;

export default function EnterpriseLogin() {
  const [, setLocation] = useLocation();
  const [requiresMFA, setRequiresMFA] = useState(false);
  const [mfaMode, setMfaMode] = useState<'totp' | 'backup'>('totp');
  const [mfaChallengeToken, setMfaChallengeToken] = useState<string | null>(null);
  const [userData, setUserData] = useState<{ id?: string; email?: string } | null>(null);
  const { isAuthenticated } = useAuth();
  const { toast } = useToast();

  useEffect(() => {
    if (isAuthenticated) {
      setLocation("/dashboard");
    }
  }, [isAuthenticated, setLocation]);

  const form = useForm<LoginForm>({
    resolver: zodResolver(loginSchema),
    defaultValues: {
      identifier: '',
      password: '',
    },
  });

  const mfaForm = useForm<MfaVerificationForm>({
    resolver: zodResolver(mfaVerificationSchema),
    defaultValues: {
      code: '',
    },
  });

  const completeLoginRedirect = async () => {
    toast({
      title: "Login Successful",
      description: "Welcome back! Redirecting to your dashboard.",
    });
    await queryClient.refetchQueries({ queryKey: ['/api/auth/user'] });
    await new Promise(resolve => setTimeout(resolve, 50));
    startTransition(() => {
      setLocation('/dashboard');
    });
  };

  const loginMutation = useMutation({
    mutationFn: async (data: LoginForm) => {
      return await apiRequest('/api/auth/enterprise/login', 'POST', {
        identifier: sanitizeSingleLineInput(data.identifier),
        password: data.password,
      });
    },
    onSuccess: async (rawResponse) => {
      const payload = rawResponse?.data ?? rawResponse;
      const freshCsrfToken =
        typeof payload?.csrfToken === 'string'
          ? payload.csrfToken
          : typeof rawResponse?.csrfToken === 'string'
            ? rawResponse.csrfToken
            : null;
      if (freshCsrfToken) {
        setCsrfTokenCache(freshCsrfToken);
      } else {
        clearCsrfTokenCache();
      }

      if (payload?.requiresMFA) {
        setUserData(payload.user ?? null);
        setMfaChallengeToken(payload.mfaChallengeToken ?? payload.challengeToken ?? null);
        setRequiresMFA(true);
        mfaForm.reset({ code: '' });
        toast({
          title: "Verification Required",
          description: "Please enter your two-factor authentication code.",
        });
      } else {
        await completeLoginRedirect();
      }
    },
    onError: (error: unknown) => {
      const errorMessage = getUserFriendlyErrorMessage(error, 'Login failed. Please try again.');
      const lower = errorMessage.toLowerCase();

      if (lower.includes('locked')) {
        form.setError('root', {
          message: 'Account is locked due to too many failed login attempts. Please try again later or reset your password.'
        });
      } else if (lower.includes('not active') || lower.includes('verify your email')) {
        form.setError('root', {
          message: 'Please verify your email address before logging in. Check your inbox for the verification link.'
        });
      } else if (lower.includes('invalid credentials')) {
        form.setError('root', {
          message: 'Invalid email/username or password. Please try again.'
        });
      } else {
        form.setError('root', { message: errorMessage });
      }
    },
  });

  const mfaVerifyMutation = useMutation({
    mutationFn: async (data: MfaVerificationForm) => {
      const cleanCode = sanitizeSingleLineInput(data.code).trim();
      if (mfaMode === 'totp' && !/^\d{6}$/.test(cleanCode)) {
        throw new Error('Please enter a valid 6-digit authenticator code.');
      }

      const enterprisePayload: Record<string, string> =
        mfaMode === 'backup'
          ? { backupCode: cleanCode }
          : { token: cleanCode };

      if (mfaChallengeToken) {
        enterprisePayload.challengeToken = mfaChallengeToken;
      }

      try {
        return await apiRequest('/api/auth/enterprise/verify-mfa-login', 'POST', enterprisePayload);
      } catch (err: unknown) {
        // Fallback to standard MFA TOTP verification route if enterprise MFA endpoint is not mounted
        if (err instanceof ApiError && err.status === 404) {
          return await apiRequest('/api/auth/mfa/verify/totp', 'POST', {
            token: mfaMode === 'totp' ? cleanCode : '000000',
            ...(mfaMode === 'backup' ? { backupCode: cleanCode } : {}),
          });
        }
        throw err;
      }
    },
    onSuccess: async (rawResponse) => {
      const payload = rawResponse?.data ?? rawResponse;
      const freshCsrfToken =
        typeof payload?.csrfToken === 'string'
          ? payload.csrfToken
          : typeof rawResponse?.csrfToken === 'string'
            ? rawResponse.csrfToken
            : null;
      if (freshCsrfToken) {
        setCsrfTokenCache(freshCsrfToken);
      } else {
        clearCsrfTokenCache();
      }
      setRequiresMFA(false);
      setMfaChallengeToken(null);
      await completeLoginRedirect();
    },
    onError: (error: unknown) => {
      const message = getUserFriendlyErrorMessage(
        error,
        mfaMode === 'backup'
          ? 'Invalid backup code. Please check the code and try again.'
          : 'Invalid authentication code. Please try again.'
      );
      mfaForm.setError('root', { message });
    },
  });

  const onSubmit = (data: LoginForm) => {
    form.clearErrors('root');
    loginMutation.mutate(data);
  };

  const onMfaSubmit = (data: MfaVerificationForm) => {
    mfaForm.clearErrors('root');
    mfaVerifyMutation.mutate(data);
  };

  if (requiresMFA) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background p-4 relative overflow-hidden">
        {/* Background Mesh Gradients */}
        <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_20%,hsl(var(--primary)/0.08),transparent_40%),radial-gradient(circle_at_70%_60%,hsl(var(--accent)/0.06),transparent_40%)] pointer-events-none" />
        <Card className="w-full max-w-md bg-card/60 backdrop-blur-xl border border-border/60 shadow-2xl relative z-10 transition-all duration-300 hover:border-primary/20">
          <CardHeader className="text-center">
            <h1 className="sr-only">Two-Factor Authentication Verification</h1>
            <div className="mx-auto w-16 h-16 bg-amber-100 dark:bg-amber-900/30 rounded-full flex items-center justify-center mb-4">
              <KeyRound className="h-8 w-8 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            </div>
            <CardTitle className="text-2xl">Two-Factor Authentication Required</CardTitle>
            <CardDescription>
              {userData?.email
                ? `Enter the verification code for ${userData.email} to complete sign in`
                : 'Enter your authentication code to complete sign in'}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="bg-blue-50 dark:bg-blue-900/30 p-4 rounded-lg">
              <div className="flex items-center gap-2 mb-1">
                <Shield className="h-5 w-5 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                <span className="font-semibold">Enhanced Security</span>
              </div>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                {mfaMode === 'totp'
                  ? 'Open your authenticator app (Google Authenticator, Microsoft Authenticator, or Authy) and enter the 6-digit code.'
                  : 'Enter one of your single-use recovery backup codes.'}
              </p>
            </div>

            <form onSubmit={mfaForm.handleSubmit(onMfaSubmit)} className="space-y-4" noValidate>
              <div className="space-y-2">
                <Label htmlFor="mfa-code">
                  {mfaMode === 'totp' ? '6-Digit Verification Code' : 'Recovery Backup Code'}
                </Label>
                <Input
                  id="mfa-code"
                  type="text"
                  inputMode={mfaMode === 'totp' ? 'numeric' : 'text'}
                  autoComplete="one-time-code"
                  placeholder={mfaMode === 'totp' ? '000000' : 'XXXX-XXXX'}
                  maxLength={mfaMode === 'totp' ? 6 : 32}
                  aria-invalid={Boolean(mfaForm.formState.errors.code || mfaForm.formState.errors.root)}
                  aria-describedby={
                    mfaForm.formState.errors.code
                      ? 'mfa-code-error'
                      : mfaForm.formState.errors.root
                        ? 'mfa-root-error'
                        : undefined
                  }
                  data-testid="input-mfa-code"
                  {...mfaForm.register('code', {
                    onChange: (e) => {
                      if (mfaMode === 'totp') {
                        const digits = String(e.target.value).replace(/\D/g, '').slice(0, 6);
                        mfaForm.setValue('code', digits, { shouldValidate: false });
                      }
                    },
                  })}
                  className={`text-center tracking-widest text-lg font-mono ${
                    mfaForm.formState.errors.code ? 'border-red-500' : ''
                  }`}
                />
                {mfaForm.formState.errors.code && (
                  <p id="mfa-code-error" role="alert" className="text-sm text-red-600">
                    {mfaForm.formState.errors.code.message}
                  </p>
                )}
              </div>

              {mfaForm.formState.errors.root && (
                <Alert variant="destructive" role="alert" id="mfa-root-error">
                  <AlertCircle className="h-4 w-4" aria-hidden="true" />
                  <AlertDescription>{mfaForm.formState.errors.root.message}</AlertDescription>
                </Alert>
              )}

              <Button
                type="submit"
                className="w-full"
                disabled={mfaVerifyMutation.isPending}
                data-testid="button-verify-mfa"
              >
                {mfaVerifyMutation.isPending ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                    Verifying...
                  </>
                ) : (
                  'Verify & Sign In'
                )}
              </Button>
            </form>

            <div className="flex flex-col gap-2 text-center">
              <Button
                type="button"
                variant="link"
                size="sm"
                data-testid="button-toggle-mfa-mode"
                onClick={() => {
                  setMfaMode((prev) => (prev === 'totp' ? 'backup' : 'totp'));
                  mfaForm.reset({ code: '' });
                  mfaForm.clearErrors();
                }}
              >
                {mfaMode === 'totp'
                  ? 'Use a recovery backup code instead'
                  : 'Use authenticator app 6-digit code'}
              </Button>
              <Button
                type="button"
                variant="outline"
                onClick={() => {
                  setRequiresMFA(false);
                  setMfaChallengeToken(null);
                  setMfaMode('totp');
                  mfaForm.reset();
                  form.reset();
                }}
              >
                Back to Login
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4 relative overflow-hidden">
      {/* Background Mesh Gradients */}
      <div className="absolute inset-0 bg-[radial-gradient(circle_at_30%_20%,hsl(var(--primary)/0.08),transparent_40%),radial-gradient(circle_at_70%_60%,hsl(var(--accent)/0.06),transparent_40%)] pointer-events-none" />
      <Card className="w-full max-w-md bg-card/60 backdrop-blur-xl border border-border/60 shadow-2xl relative z-10 transition-all duration-300 hover:border-primary/20">
        <CardHeader className="text-center">
          <h1 className="sr-only">Sign In to CyberDocGen</h1>
          <div className="mx-auto w-16 h-16 bg-blue-100 dark:bg-blue-900/30 rounded-full flex items-center justify-center mb-4">
            <Lock className="h-8 w-8 text-blue-600 dark:text-blue-400" aria-hidden="true" />
          </div>
          <CardTitle className="text-2xl">Sign In to CyberDocGen</CardTitle>
          <CardDescription>
            Enterprise-grade authentication with advanced security features
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
            <div className="space-y-2">
              <Label htmlFor="identifier">Email or Username</Label>
              <div className="relative">
                <Mail className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-gray-400" aria-hidden="true" />
                <Input
                  id="identifier"
                  type="text"
                  placeholder="your.email@company.com or username"
                  aria-invalid={Boolean(form.formState.errors.identifier)}
                  aria-describedby={form.formState.errors.identifier ? 'identifier-error' : undefined}
                  {...form.register('identifier')}
                  className={`pl-10 ${form.formState.errors.identifier ? 'border-red-500' : ''}`}
                  autoComplete="username"
                />
              </div>
              {form.formState.errors.identifier && (
                <p id="identifier-error" role="alert" className="text-sm text-red-600">
                  {form.formState.errors.identifier.message}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <Label htmlFor="password">Password</Label>
                <Link href="/forgot-password" className="text-sm text-blue-600 dark:text-blue-400 hover:underline">
                    Forgot password?
                </Link>
              </div>
              <div className="relative">
                <Lock className="absolute left-3 top-1/2 transform -translate-y-1/2 h-4 w-4 text-gray-400" aria-hidden="true" />
                <Input
                  id="password"
                  type="password"
                  placeholder="Enter your password"
                  aria-invalid={Boolean(form.formState.errors.password)}
                  aria-describedby={form.formState.errors.password ? 'password-error' : undefined}
                  {...form.register('password')}
                  className={`pl-10 ${form.formState.errors.password ? 'border-red-500' : ''}`}
                  autoComplete="current-password"
                />
              </div>
              {form.formState.errors.password && (
                <p id="password-error" role="alert" className="text-sm text-red-600">
                  {form.formState.errors.password.message}
                </p>
              )}
            </div>

            {form.formState.errors.root && (
              <Alert variant="destructive" role="alert">
                <AlertCircle className="h-4 w-4" aria-hidden="true" />
                <AlertDescription>{form.formState.errors.root.message}</AlertDescription>
              </Alert>
            )}

            <Button
              type="submit"
              className="w-full"
              disabled={loginMutation.isPending}
            >
              {loginMutation.isPending ? 'Signing in...' : 'Sign In'}
            </Button>

            <div className="relative">
              <div className="absolute inset-0 flex items-center">
                <span className="w-full border-t" />
              </div>
              <div className="relative flex justify-center text-xs uppercase">
                <span className="bg-background px-2 text-muted-foreground">
                  Or continue with
                </span>
              </div>
            </div>

            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={() => window.location.href = '/api/login'}
              data-testid="button-replit-login"
            >
              <Shield className="mr-2 h-4 w-4" aria-hidden="true" />
              Sign in with Replit
            </Button>

            <Button
              type="button"
              variant="default"
              className="w-full bg-[#00a4ef] hover:bg-[#008ad3] text-white"
              onClick={() => window.location.href = '/api/auth/microsoft/login'}
              data-testid="button-microsoft-login"
            >
              <svg className="mr-2 h-4 w-4" viewBox="0 0 23 23" aria-hidden="true">
                <path fill="#f3f3f3" d="M0 0h23v23H0z" />
                <path fill="#f25022" d="M1 1h10v10H1z" />
                <path fill="#7fba00" d="M12 1h10v10H12z" />
                <path fill="#00a4ef" d="M1 12h10v10H1z" />
                <path fill="#ffb900" d="M12 12h10v10H12z" />
              </svg>
              Sign in with Microsoft
            </Button>

            <div className="grid grid-cols-2 gap-2 text-sm">
              <div className="flex items-center gap-2 text-gray-600 dark:text-gray-400">
                <Shield className="h-4 w-4" aria-hidden="true" />
                <span>MFA Support</span>
              </div>
              <div className="flex items-center gap-2 text-gray-600 dark:text-gray-400">
                <KeyRound className="h-4 w-4" aria-hidden="true" />
                <span>Passkeys</span>
              </div>
            </div>

            <div className="text-center text-sm">
              <span className="text-gray-600 dark:text-gray-400">Don't have an account? </span>
              <Link href="/enterprise-signup" className="text-blue-600 dark:text-blue-400 hover:underline font-medium">
                  Create enterprise account
              </Link>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
