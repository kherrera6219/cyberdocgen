import React, { useState, useEffect, useCallback } from 'react';
import { Button } from '../components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { Alert, AlertDescription } from '../components/ui/alert';
import { Badge } from '../components/ui/badge';
import { Separator } from '../components/ui/separator';
import { ErrorCard } from '../components/ui/loading-error-states';
import {
  Shield,
  Smartphone,
  QrCode,
  Key,
  CheckCircle,
  XCircle,
  Copy,
  Download,
  Loader2,
} from 'lucide-react';
import { useAuth } from '../hooks/useAuth';
import { logger } from '../utils/logger';
import { useToast } from '../hooks/use-toast';
import { apiRequest } from '../lib/queryClient';
import { getUserFriendlyErrorMessage } from '../lib/errorFormatter';

interface MFAStatus {
  enabled: boolean;
  totpEnabled: boolean;
  smsEnabled: boolean;
  backupCodesGenerated: boolean;
}

interface TOTPSetup {
  secret: string;
  qrCode: string;
  manualEntryKey: string;
}

export default function MFASetupPage() {
  useAuth();
  useToast();
  const [status, setStatus] = useState<MFAStatus | null>(null);
  const [statusLoadError, setStatusLoadError] = useState<string | null>(null);
  const [totpSetup, setTotpSetup] = useState<TOTPSetup | null>(null);
  const [backupCodes, setBackupCodes] = useState<string[]>([]);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [verificationCode, setVerificationCode] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const [activeStep, setActiveStep] = useState<'status' | 'totp-setup' | 'sms-setup' | 'backup-codes'>('status');

  const loadMFAStatus = useCallback(async () => {
    setStatusLoadError(null);
    try {
      const response = await apiRequest('/api/auth/mfa/status', 'GET');
      const data = response?.data ?? response;
      setStatus({
        enabled: Boolean(data?.enabled ?? data?.totpEnabled ?? data?.smsEnabled),
        totpEnabled: Boolean(data?.totpEnabled),
        smsEnabled: Boolean(data?.smsEnabled),
        backupCodesGenerated: Boolean(data?.backupCodesGenerated),
      });
    } catch (err) {
      logger.error('Failed to load MFA status:', err);
      setStatusLoadError(getUserFriendlyErrorMessage(err, 'Unable to load MFA status. Please try again.'));
    }
  }, []);

  useEffect(() => {
    void loadMFAStatus();
  }, [loadMFAStatus]);

  const setupTOTP = async () => {
    setIsLoading(true);
    setError('');

    try {
      const response = await apiRequest('/api/auth/mfa/setup/totp', 'POST');
      const data = response?.data ?? response;
      setTotpSetup({
        secret: data?.secret ?? data?.manualEntryKey ?? '',
        qrCode: data?.qrCode ?? data?.qrCodeUrl ?? '',
        manualEntryKey: data?.manualEntryKey ?? data?.secret ?? '',
      });
      setActiveStep('totp-setup');
    } catch (err: unknown) {
      setError(getUserFriendlyErrorMessage(err, 'Failed to setup TOTP authentication.'));
    } finally {
      setIsLoading(false);
    }
  };

  const verifyTOTP = async () => {
    if (!verificationCode) return;

    setIsLoading(true);
    setError('');

    try {
      await apiRequest('/api/auth/mfa/verify/totp', 'POST', {
        token: verificationCode,
      });
      setSuccess('TOTP authentication enabled successfully!');
      setVerificationCode('');
      void loadMFAStatus();
      setActiveStep('status');
    } catch (err: unknown) {
      setError(getUserFriendlyErrorMessage(err, 'Failed to verify TOTP code.'));
    } finally {
      setIsLoading(false);
    }
  };

  const setupSMS = async () => {
    if (!phoneNumber) return;

    setIsLoading(true);
    setError('');

    try {
      await apiRequest('/api/auth/mfa/setup/sms', 'POST', {
        phoneNumber,
      });
      setSuccess('SMS verification code sent!');
      setActiveStep('sms-setup');
    } catch (err: unknown) {
      setError(getUserFriendlyErrorMessage(err, 'Failed to setup SMS verification.'));
    } finally {
      setIsLoading(false);
    }
  };

  const verifySMS = async () => {
    if (!verificationCode) return;

    setIsLoading(true);
    setError('');

    try {
      await apiRequest('/api/auth/mfa/verify/sms', 'POST', {
        code: verificationCode,
      });
      setSuccess('SMS authentication enabled successfully!');
      setVerificationCode('');
      void loadMFAStatus();
      setActiveStep('status');
    } catch (err: unknown) {
      setError(getUserFriendlyErrorMessage(err, 'Failed to verify SMS code.'));
    } finally {
      setIsLoading(false);
    }
  };

  const generateBackupCodes = async () => {
    setIsLoading(true);
    setError('');

    try {
      const response = await apiRequest('/api/auth/mfa/backup-codes', 'POST');
      const data = response?.data ?? response;
      setBackupCodes(data?.codes ?? data?.backupCodes ?? []);
      setActiveStep('backup-codes');
      void loadMFAStatus();
    } catch (err: unknown) {
      setError(getUserFriendlyErrorMessage(err, 'Failed to generate backup codes.'));
    } finally {
      setIsLoading(false);
    }
  };

  const copyToClipboard = (text: string) => {
    navigator.clipboard.writeText(text);
    setSuccess('Copied to clipboard!');
    setTimeout(() => setSuccess(''), 2000);
  };

  const downloadBackupCodes = () => {
    const content = `CyberDocGen MFA Backup Codes\nGenerated: ${new Date().toISOString()}\n\n${backupCodes.join('\n')}\n\nStore these codes securely. Each code can only be used once.`;
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'cyberdocgen-backup-codes.txt';
    a.click();
    URL.revokeObjectURL(url);
  };

  if (statusLoadError && !status) {
    return (
      <div className="container mx-auto py-8 px-4 max-w-4xl space-y-6">
        <h1 className="text-3xl font-bold">Multi-Factor Authentication</h1>
        <ErrorCard
          title="Failed to load MFA status"
          message={statusLoadError}
          onRetry={() => void loadMFAStatus()}
        />
      </div>
    );
  }

  if (!status) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen" role="status" aria-live="polite" aria-busy="true">
        <h1 className="sr-only">Loading MFA Setup</h1>
        <Loader2 className="h-8 w-8 animate-spin" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="container mx-auto py-8 px-4 max-w-4xl">
      <div className="mb-8">
        <h1 className="text-3xl font-bold">Multi-Factor Authentication</h1>
        <p className="text-gray-600 dark:text-gray-400 mt-2">
          Enhance your account security with additional authentication methods
        </p>
      </div>

      {error && (
        <Alert variant="destructive" role="alert" className="mb-6">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {success && (
        <Alert role="status" className="mb-6">
          <CheckCircle className="h-4 w-4" aria-hidden="true" />
          <AlertDescription>{success}</AlertDescription>
        </Alert>
      )}

      {activeStep === 'status' && (
        <div className="grid gap-6 md:grid-cols-2 lg:grid-cols-3">
          {/* TOTP Authentication */}
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <Shield className="h-6 w-6 text-blue-600" aria-hidden="true" />
                {status.totpEnabled ? (
                  <Badge variant="default" className="bg-green-100 text-green-800">
                    <CheckCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                    Enabled
                  </Badge>
                ) : (
                  <Badge variant="secondary">
                    <XCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                    Disabled
                  </Badge>
                )}
              </div>
              <CardTitle>Authenticator App</CardTitle>
              <CardDescription>
                Use Google Authenticator, Authy, or similar apps for time-based codes
              </CardDescription>
            </CardHeader>
            <CardContent>
              {!status.totpEnabled ? (
                <Button onClick={setupTOTP} disabled={isLoading} className="w-full">
                  {isLoading ? (
                    <>
                      <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                      Setting up...
                    </>
                  ) : (
                    'Setup Authenticator'
                  )}
                </Button>
              ) : (
                <div className="text-sm text-green-600 flex items-center gap-1">
                  <CheckCircle className="w-4 h-4" aria-hidden="true" /> Authenticator app is configured and active
                </div>
              )}
            </CardContent>
          </Card>

          {/* SMS Authentication */}
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <Smartphone className="h-6 w-6 text-green-600" aria-hidden="true" />
                {status.smsEnabled ? (
                  <Badge variant="default" className="bg-green-100 text-green-800">
                    <CheckCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                    Enabled
                  </Badge>
                ) : (
                  <Badge variant="secondary">
                    <XCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                    Disabled
                  </Badge>
                )}
              </div>
              <CardTitle>SMS Verification</CardTitle>
              <CardDescription>
                Receive verification codes via text message
              </CardDescription>
            </CardHeader>
            <CardContent>
              {!status.smsEnabled ? (
                <div className="space-y-3">
                  <Input
                    type="tel"
                    placeholder="+1 (555) 123-4567"
                    aria-label="Phone number for SMS MFA"
                    value={phoneNumber}
                    onChange={(e) => setPhoneNumber(e.target.value)}
                  />
                  <Button
                    onClick={setupSMS}
                    disabled={!phoneNumber || isLoading}
                    className="w-full"
                  >
                    {isLoading ? (
                      <>
                        <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                        Setting up...
                      </>
                    ) : (
                      'Setup SMS'
                    )}
                  </Button>
                </div>
              ) : (
                <div className="text-sm text-green-600 flex items-center gap-1">
                  <CheckCircle className="w-4 h-4" aria-hidden="true" /> SMS verification is configured and active
                </div>
              )}
            </CardContent>
          </Card>

          {/* Backup Codes */}
          <Card>
            <CardHeader>
              <div className="flex items-center justify-between">
                <Key className="h-6 w-6 text-orange-600" aria-hidden="true" />
                {status.backupCodesGenerated ? (
                  <Badge variant="default" className="bg-green-100 text-green-800">
                    <CheckCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                    Generated
                  </Badge>
                ) : (
                  <Badge variant="secondary">
                    <XCircle className="w-3 h-3 mr-1" aria-hidden="true" />
                    Not Generated
                  </Badge>
                )}
              </div>
              <CardTitle>Backup Codes</CardTitle>
              <CardDescription>
                Single-use codes for account recovery
              </CardDescription>
            </CardHeader>
            <CardContent>
              <Button
                onClick={generateBackupCodes}
                disabled={isLoading}
                className="w-full"
                variant={status.backupCodesGenerated ? "outline" : "default"}
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                    Generating...
                  </>
                ) : status.backupCodesGenerated ? (
                  'Regenerate Codes'
                ) : (
                  'Generate Codes'
                )}
              </Button>
            </CardContent>
          </Card>
        </div>
      )}

      {activeStep === 'totp-setup' && totpSetup && (
        <Card className="max-w-md mx-auto">
          <CardHeader className="text-center">
            <QrCode className="h-12 w-12 mx-auto mb-4 text-blue-600" aria-hidden="true" />
            <CardTitle>Setup Authenticator App</CardTitle>
            <CardDescription>
              Scan the QR code with your authenticator app or enter the key manually
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-6">
            <div className="text-center">
              <img
                src={totpSetup.qrCode}
                alt="TOTP QR Code"
                loading="lazy"
                decoding="async"
                className="mx-auto border rounded-lg p-4 bg-white"
              />
            </div>

            <div>
              <label htmlFor="manual-entry-key" className="text-sm font-medium">Manual Entry Key:</label>
              <div className="flex items-center space-x-2 mt-1">
                <Input
                  id="manual-entry-key"
                  value={totpSetup.manualEntryKey}
                  readOnly
                  className="font-mono text-sm"
                />
                <Button
                  size="sm"
                  variant="outline"
                  aria-label="Copy manual entry key"
                  onClick={() => copyToClipboard(totpSetup.manualEntryKey)}
                >
                  <Copy className="h-4 w-4" aria-hidden="true" />
                </Button>
              </div>
            </div>

            <Separator />

            <div>
              <label htmlFor="totp-verification-code" className="text-sm font-medium">Verification Code:</label>
              <Input
                id="totp-verification-code"
                type="text"
                placeholder="000000"
                value={verificationCode}
                onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="text-center text-xl tracking-wider mt-1"
                maxLength={6}
              />
            </div>

            <div className="flex space-x-2">
              <Button
                variant="outline"
                onClick={() => setActiveStep('status')}
                className="flex-1"
              >
                Cancel
              </Button>
              <Button
                onClick={verifyTOTP}
                disabled={!verificationCode || verificationCode.length !== 6 || isLoading}
                className="flex-1"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                    Verifying...
                  </>
                ) : (
                  'Verify & Enable'
                )}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {activeStep === 'sms-setup' && (
        <Card className="max-w-md mx-auto">
          <CardHeader className="text-center">
            <Smartphone className="h-12 w-12 mx-auto mb-4 text-green-600" aria-hidden="true" />
            <CardTitle>Verify Phone Number</CardTitle>
            <CardDescription>
              Enter the verification code sent to your phone
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div>
              <label htmlFor="sms-verification-code" className="text-sm font-medium">Verification Code:</label>
              <Input
                id="sms-verification-code"
                type="text"
                placeholder="000000"
                value={verificationCode}
                onChange={(e) => setVerificationCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                className="text-center text-xl tracking-wider mt-1"
                maxLength={6}
              />
            </div>

            <div className="flex space-x-2">
              <Button
                variant="outline"
                onClick={() => setActiveStep('status')}
                className="flex-1"
              >
                Cancel
              </Button>
              <Button
                onClick={verifySMS}
                disabled={!verificationCode || verificationCode.length !== 6 || isLoading}
                className="flex-1"
              >
                {isLoading ? (
                  <>
                    <Loader2 className="mr-2 h-4 w-4 animate-spin" aria-hidden="true" />
                    Verifying...
                  </>
                ) : (
                  'Verify & Enable'
                )}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}

      {activeStep === 'backup-codes' && backupCodes.length > 0 && (
        <Card className="max-w-md mx-auto">
          <CardHeader className="text-center">
            <Key className="h-12 w-12 mx-auto mb-4 text-orange-600" aria-hidden="true" />
            <CardTitle>Backup Codes Generated</CardTitle>
            <CardDescription>
              Save these codes securely. Each can only be used once.
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-2 font-mono text-sm">
              {backupCodes.map((code, index) => (
                <div key={index} className="p-2 bg-gray-50 dark:bg-gray-800 rounded text-center">
                  {code}
                </div>
              ))}
            </div>

            <Alert>
              <AlertDescription>
                Store these codes in a secure location. You'll need them to access your account if you lose your primary MFA method.
              </AlertDescription>
            </Alert>

            <div className="flex space-x-2">
              <Button
                variant="outline"
                onClick={() => copyToClipboard(backupCodes.join('\n'))}
                className="flex-1"
              >
                <Copy className="mr-2 h-4 w-4" aria-hidden="true" />
                Copy All
              </Button>
              <Button
                variant="outline"
                onClick={downloadBackupCodes}
                className="flex-1"
              >
                <Download className="mr-2 h-4 w-4" aria-hidden="true" />
                Download
              </Button>
            </div>

            <Button
              onClick={() => setActiveStep('status')}
              className="w-full"
            >
              Done
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
