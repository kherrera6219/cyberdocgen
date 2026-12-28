import { useState } from 'react';
import { useLocation, Link } from 'wouter';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { CheckCircle, AlertCircle, Lock, Mail, Shield, Zap, Smartphone } from 'lucide-react';
import { apiRequest } from '@/lib/queryClient';
import { getUserFriendlyErrorMessage } from '@/lib/errorFormatter';
import { useMutation } from '@tanstack/react-query';
import { useToast } from '@/hooks/use-toast';
import { sanitizeEmailInput, sanitizeSingleLineInput } from '@/lib/inputSanitization';

const signupSchema = z.object({
  email: z.string().email('Invalid email address'),
  password: z.string()
    .min(12, 'Password must be at least 12 characters')
    .regex(/^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[@$!%*?&])[A-Za-z\d@$!%*?&]/,
           'Password must contain uppercase, lowercase, number, and special character'),
  confirmPassword: z.string(),
  firstName: z.string().min(1, 'First name required'),
  lastName: z.string().min(1, 'Last name required'),
  phoneNumber: z.union([
    z.literal(''),
    z.string().regex(/^\+?[1-9]\d{1,14}$/, 'Invalid phone number format'),
  ]).optional(),
}).refine((data) => data.password === data.confirmPassword, {
  message: "Passwords don't match",
  path: ["confirmPassword"],
});

type SignupForm = z.infer<typeof signupSchema>;

export default function EnterpriseSignup() {
  const [, setLocation] = useLocation();
  const [step, setStep] = useState<'form' | 'success'>('form');
  const [accountData, setAccountData] = useState<any>(null);
  const { toast } = useToast();

  const form = useForm<SignupForm>({
    resolver: zodResolver(signupSchema),
    defaultValues: {
      email: '',
      password: '',
      confirmPassword: '',
      firstName: '',
      lastName: '',
      phoneNumber: '',
    },
  });

  const signupMutation = useMutation({
    mutationFn: async (data: SignupForm) => {
      const { confirmPassword: _confirmPassword, ...signupData } = data;
      return apiRequest('/api/auth/enterprise/signup', 'POST', {
        ...signupData,
        email: sanitizeEmailInput(signupData.email),
        firstName: sanitizeSingleLineInput(signupData.firstName),
        lastName: sanitizeSingleLineInput(signupData.lastName),
        phoneNumber: signupData.phoneNumber
          ? sanitizeSingleLineInput(signupData.phoneNumber)
          : undefined,
      });
    },
    onSuccess: (rawResponse) => {
      setAccountData(rawResponse?.data ?? rawResponse);
      setStep('success');
      toast({
        title: "Account Created",
        description: "Please check your email to verify your account.",
      });
    },
    onError: (error: unknown) => {
      const friendlyMessage = getUserFriendlyErrorMessage(error, 'Account creation failed. Please try again.');
      if (friendlyMessage.toLowerCase().includes('already exists')) {
        form.setError('email', { message: 'An account with this email already exists' });
      } else {
        form.setError('root', { message: friendlyMessage });
      }
      toast({
        title: "Signup Failed",
        description: friendlyMessage,
        variant: "destructive",
      });
    },
  });

  const verifyEmailMutation = useMutation({
    mutationFn: async (token: string) => {
      return apiRequest('/api/auth/enterprise/verify-email', 'POST', {
        token: sanitizeSingleLineInput(token),
      });
    },
    onSuccess: () => {
      setLocation('/login');
    },
    onError: (error: unknown) => {
      toast({
        title: "Verification Failed",
        description: getUserFriendlyErrorMessage(error, 'Email verification failed. Please try again.'),
        variant: "destructive",
      });
    },
  });

  const onSubmit = (data: SignupForm) => {
    form.clearErrors('root');
    signupMutation.mutate(data);
  };

  const handleEmailVerification = () => {
    if (accountData?.emailVerificationToken) {
      verifyEmailMutation.mutate(accountData.emailVerificationToken);
    }
  };

  if (step === 'success') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 dark:from-gray-900 dark:to-gray-800 p-4">
        <Card className="w-full max-w-lg">
          <CardHeader className="text-center">
            <h1 className="sr-only">Account Created Successfully</h1>
            <div className="mx-auto w-16 h-16 bg-green-100 dark:bg-green-900/30 rounded-full flex items-center justify-center mb-4">
              <CheckCircle className="h-8 w-8 text-green-600 dark:text-green-400" aria-hidden="true" />
            </div>
            <CardTitle className="text-2xl">Account Created Successfully!</CardTitle>
            <CardDescription>
              Your enterprise account has been created. Please verify your email to complete the setup.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="bg-blue-50 dark:bg-blue-900/30 p-4 rounded-lg">
              <div className="flex items-center gap-2 mb-2">
                <Mail className="h-5 w-5 text-blue-600 dark:text-blue-400" aria-hidden="true" />
                <span className="font-semibold">Email Verification Required</span>
              </div>
              <p className="text-sm text-gray-600 dark:text-gray-300">
                We've sent a verification link to <strong>{accountData?.user?.email}</strong>
              </p>
            </div>

            <div className="space-y-3">
              <h3 className="font-semibold flex items-center gap-2">
                <Shield className="h-5 w-5" aria-hidden="true" />
                Account Features
              </h3>
              <ul className="space-y-2 text-sm">
                <li className="flex items-center gap-2">
                  <Badge variant="secondary"><CheckCircle className="w-3 h-3" aria-hidden="true" /></Badge>
                  Enterprise-grade security
                </li>
                <li className="flex items-center gap-2">
                  <Badge variant="secondary"><Zap className="w-3 h-3" aria-hidden="true" /></Badge>
                  Multi-factor authentication support
                </li>
                <li className="flex items-center gap-2">
                  <Badge variant="secondary"><Lock className="w-3 h-3" aria-hidden="true" /></Badge>
                  Passkey authentication
                </li>
                <li className="flex items-center gap-2">
                  <Badge variant="secondary"><Smartphone className="w-3 h-3" aria-hidden="true" /></Badge>
                  Google Authenticator integration
                </li>
              </ul>
            </div>

            {accountData?.emailVerificationToken && (
              <Button
                onClick={handleEmailVerification}
                className="w-full"
                disabled={verifyEmailMutation.isPending}
              >
                {verifyEmailMutation.isPending ? 'Verifying...' : 'Verify Email Now (Dev Only)'}
              </Button>
            )}

            <div className="text-center">
              <Button asChild variant="outline">
                <Link href="/login">Back to Login</Link>
              </Button>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-blue-50 to-indigo-100 dark:from-gray-900 dark:to-gray-800 p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <h1 className="sr-only">Create Enterprise Account</h1>
          <div className="mx-auto w-16 h-16 bg-blue-100 dark:bg-blue-900/30 rounded-full flex items-center justify-center mb-4">
            <Shield className="h-8 w-8 text-blue-600 dark:text-blue-400" aria-hidden="true" />
          </div>
          <CardTitle className="text-2xl">Create Enterprise Account</CardTitle>
          <CardDescription>
            Join CyberDocGen with enterprise-grade security and authentication options
          </CardDescription>
        </CardHeader>
        <CardContent>
          <form onSubmit={form.handleSubmit(onSubmit)} className="space-y-4" noValidate>
            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <Label htmlFor="firstName">First Name</Label>
                <Input
                  id="firstName"
                  aria-invalid={Boolean(form.formState.errors.firstName)}
                  aria-describedby={form.formState.errors.firstName ? 'firstName-error' : undefined}
                  {...form.register('firstName')}
                  className={form.formState.errors.firstName ? 'border-red-500' : ''}
                />
                {form.formState.errors.firstName && (
                  <p id="firstName-error" role="alert" className="text-sm text-red-600">
                    {form.formState.errors.firstName.message}
                  </p>
                )}
              </div>
              <div className="space-y-2">
                <Label htmlFor="lastName">Last Name</Label>
                <Input
                  id="lastName"
                  aria-invalid={Boolean(form.formState.errors.lastName)}
                  aria-describedby={form.formState.errors.lastName ? 'lastName-error' : undefined}
                  {...form.register('lastName')}
                  className={form.formState.errors.lastName ? 'border-red-500' : ''}
                />
                {form.formState.errors.lastName && (
                  <p id="lastName-error" role="alert" className="text-sm text-red-600">
                    {form.formState.errors.lastName.message}
                  </p>
                )}
              </div>
            </div>

            <div className="space-y-2">
              <Label htmlFor="email">Email</Label>
              <Input
                id="email"
                type="email"
                aria-invalid={Boolean(form.formState.errors.email)}
                aria-describedby={form.formState.errors.email ? 'email-error' : undefined}
                {...form.register('email')}
                className={form.formState.errors.email ? 'border-red-500' : ''}
              />
              {form.formState.errors.email && (
                <p id="email-error" role="alert" className="text-sm text-red-600">
                  {form.formState.errors.email.message}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="phoneNumber">Phone Number (Optional)</Label>
              <Input
                id="phoneNumber"
                type="tel"
                placeholder="+1234567890"
                aria-invalid={Boolean(form.formState.errors.phoneNumber)}
                aria-describedby={form.formState.errors.phoneNumber ? 'phoneNumber-error' : undefined}
                {...form.register('phoneNumber')}
                className={form.formState.errors.phoneNumber ? 'border-red-500' : ''}
              />
              {form.formState.errors.phoneNumber && (
                <p id="phoneNumber-error" role="alert" className="text-sm text-red-600">
                  {form.formState.errors.phoneNumber.message}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="password">Password</Label>
              <Input
                id="password"
                type="password"
                autoComplete="new-password"
                aria-invalid={Boolean(form.formState.errors.password)}
                aria-describedby={form.formState.errors.password ? 'password-error' : undefined}
                {...form.register('password')}
                className={form.formState.errors.password ? 'border-red-500' : ''}
              />
              {form.formState.errors.password && (
                <p id="password-error" role="alert" className="text-sm text-red-600">
                  {form.formState.errors.password.message}
                </p>
              )}
            </div>

            <div className="space-y-2">
              <Label htmlFor="confirmPassword">Confirm Password</Label>
              <Input
                id="confirmPassword"
                type="password"
                autoComplete="new-password"
                aria-invalid={Boolean(form.formState.errors.confirmPassword)}
                aria-describedby={form.formState.errors.confirmPassword ? 'confirmPassword-error' : undefined}
                {...form.register('confirmPassword')}
                className={form.formState.errors.confirmPassword ? 'border-red-500' : ''}
              />
              {form.formState.errors.confirmPassword && (
                <p id="confirmPassword-error" role="alert" className="text-sm text-red-600">
                  {form.formState.errors.confirmPassword.message}
                </p>
              )}
            </div>

            <div className="bg-amber-50 dark:bg-amber-900/30 p-3 rounded-lg">
              <div className="flex items-start gap-2">
                <Lock className="h-4 w-4 text-amber-600 dark:text-amber-400 mt-0.5" aria-hidden="true" />
                <div className="text-sm">
                  <p className="font-semibold text-amber-800 dark:text-amber-300">Password Requirements:</p>
                  <ul className="text-amber-700 dark:text-amber-400 mt-1 space-y-1">
                    <li>• Minimum 12 characters</li>
                    <li>• Include uppercase and lowercase letters</li>
                    <li>• Include numbers and special characters</li>
                  </ul>
                </div>
              </div>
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
              disabled={signupMutation.isPending}
            >
              {signupMutation.isPending ? 'Creating Account...' : 'Create Enterprise Account'}
            </Button>

            <div className="text-center text-sm">
              <span className="text-gray-600 dark:text-gray-400">Already have an account? </span>
              <Link href="/login" className="text-blue-600 dark:text-blue-400 hover:underline font-medium">
                Sign in
              </Link>
            </div>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}
