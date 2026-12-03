/**
 * Operator-run roster seed for EOD Pulse. Not part of the app request path.
 *
 * Usage (values come from the operator, nothing is hard-coded in the repo):
 *   npm run seed:team -- \
 *     --member "blairbalogun@gmail.com|city_admin|Uyo|Blair Balogun" \
 *     --member "margretnathaniel1@gmail.com|city_admin|Calabar|Margret Nathaniel" \
 *     --member "enwonontuk20@gmail.com|city_admin|Uyo|Name" ...
 *
 * Format: email|pulse_role|city|display_name
 *   pulse_role: city_admin (needs city Uyo or Calabar) or engineer (city must be "-" or empty)
 *
 * Environment (server-side only, never sent to the browser):
 *   SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY
 *
 * Idempotent: re-running updates the same roster rows. Emails with no Sendo account, or
 * accounts that are not admins yet, are reported and skipped. Create the account first, then
 * re-run. The script never creates accounts or grants admin rights.
 */
import dotenv from 'dotenv';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const PULSE_ROLES = ['city_admin', 'engineer'] as const;
const CITIES = ['Calabar', 'Uyo'] as const;

type PulseRole = (typeof PULSE_ROLES)[number];
type City = (typeof CITIES)[number];

interface MemberSpec {
  email: string;
  pulseRole: PulseRole;
  city: City | null;
  displayName: string;
}

export function parseMemberSpec(raw: string): MemberSpec {
  const parts = raw.split('|').map((p) => p.trim());
  if (parts.length !== 4) {
    throw new Error(`Expected email|pulse_role|city|display_name, got: ${raw}`);
  }
  const [email, pulseRole, cityRaw, displayName] = parts;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`Invalid email: ${email}`);
  if (!(PULSE_ROLES as readonly string[]).includes(pulseRole)) {
    throw new Error(`Invalid pulse_role for ${email}: ${pulseRole}`);
  }
  let city: City | null = null;
  if (pulseRole === 'city_admin') {
    if (!(CITIES as readonly string[]).includes(cityRaw)) {
      throw new Error(`City Admin ${email} needs a city of ${CITIES.join(' or ')}`);
    }
    city = cityRaw as City;
  } else if (cityRaw && cityRaw !== '-') {
    throw new Error(`Engineer ${email} must not have a city`);
  }
  if (!displayName) throw new Error(`Display name is required for ${email}`);
  return { email: email.toLowerCase(), pulseRole: pulseRole as PulseRole, city, displayName };
}

function readMemberArgs(argv: string[]): string[] {
  const specs: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--member' && argv[i + 1]) {
      specs.push(argv[i + 1]);
      i += 1;
    }
  }
  return specs;
}

async function main(): Promise<void> {
  const url = process.env.SUPABASE_URL?.trim();
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !serviceKey) {
    console.error('SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in the environment.');
    process.exit(1);
  }

  const specs = readMemberArgs(process.argv.slice(2)).map(parseMemberSpec);
  if (specs.length === 0) {
    console.error('Pass at least one --member "email|pulse_role|city|display_name".');
    process.exit(1);
  }

  const supabase = createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
  });

  const updated: string[] = [];
  const missing: string[] = [];
  const notAdmin: string[] = [];

  for (const spec of specs) {
    const { data: user, error: lookupError } = await supabase
      .from('users')
      .select('id, email, is_admin')
      .ilike('email', spec.email)
      .maybeSingle();
    if (lookupError) {
      console.error(`Lookup failed for ${spec.email}: ${lookupError.message}`);
      process.exit(1);
    }
    if (!user) {
      missing.push(spec.email);
      continue;
    }
    if (!user.is_admin) {
      notAdmin.push(spec.email);
      continue;
    }

    const { error: upsertError } = await supabase.from('team_members').upsert(
      {
        user_id: user.id,
        pulse_role: spec.pulseRole,
        city: spec.city,
        display_name: spec.displayName,
        active: true,
      },
      { onConflict: 'user_id' },
    );
    if (upsertError) {
      console.error(`Roster update failed for ${spec.email}: ${upsertError.message}`);
      process.exit(1);
    }
    updated.push(`${spec.email} (${spec.pulseRole}${spec.city ? `, ${spec.city}` : ''})`);
  }

  console.log(`Roster updated: ${updated.length}`);
  updated.forEach((line) => console.log(`  + ${line}`));
  if (missing.length) {
    console.log(`No Sendo account yet (create it, then re-run): ${missing.length}`);
    missing.forEach((email) => console.log(`  - ${email}`));
  }
  if (notAdmin.length) {
    console.log(`Account exists but is not an admin (set is_admin first): ${notAdmin.length}`);
    notAdmin.forEach((email) => console.log(`  ! ${email}`));
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
