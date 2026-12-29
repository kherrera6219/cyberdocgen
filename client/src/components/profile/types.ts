export interface ProfilePreferences {
  theme?: "light" | "dark" | "system";
  language?: string;
  timezone?: string;
  dateFormat?: string;
  dashboardLayout?: "compact" | "standard" | "expanded";
  defaultFramework?: string;
  aiAssistantEnabled?: boolean;
}

export interface NotificationSettings {
  emailNotifications?: boolean;
  documentUpdates?: boolean;
  complianceAlerts?: boolean;
  teamActivity?: boolean;
  weeklyDigest?: boolean;
  securityAlerts?: boolean;
  marketingEmails?: boolean;
}

export interface ProfileData {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  profileImageUrl: string | null;
  role: string;
  phoneNumber: string | null;
  emailVerified: boolean;
  phoneVerified: boolean;
  twoFactorEnabled: boolean;
  profilePreferences: ProfilePreferences;
  notificationSettings: NotificationSettings;
  createdAt: string;
  lastLoginAt: string | null;
}
