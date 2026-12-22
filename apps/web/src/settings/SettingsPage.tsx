import { Page } from '../ui/Page.tsx';
import { PasswordSection, ProfileSection } from './ProfileSection.tsx';
import { ConnectorsSection } from './ConnectorsSection.tsx';
import { GradingApiSection } from './GradingApiSection.tsx';

/** One page for the account: who you are (profile and photo), how you sign in, the services the AI TA may use, and (staff) the grading API keys. */
export function SettingsPage() {
  return (
    <Page title="Settings" width="max-w-3xl">
      <ProfileSection />
      <PasswordSection />
      <ConnectorsSection />
      <GradingApiSection />
    </Page>
  );
}
