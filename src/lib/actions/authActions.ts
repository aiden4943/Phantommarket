import {
  collection,
  doc,
  getDoc,
  getDocs,
  increment,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import type { User } from 'firebase/auth';
import { db } from '../firebase';
import {
  asActionError,
  DEFAULT_COINS,
  DEFAULT_PLATFORM_SETTINGS,
  isOwnerEmail,
  pushAdminFeed,
  sanitizeText,
} from './common';

function generateUsernameBase(name: string, email: string, uid: string): string {
  const source = name && name !== 'Trader' ? name : email.split('@')[0] || 'trader';
  const cleaned = source.toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 16);
  return cleaned.length >= 3 ? cleaned : `trader_${uid.slice(0, 5).toLowerCase()}`;
}

export async function bootstrapUser(
  firebaseUser: User,
  refCodeRaw = ''
): Promise<{ isNew: boolean; role: string; username: string }> {
  try {
    const email = (firebaseUser.email || '').toLowerCase();
    const isOwner = isOwnerEmail(email);
    const refCodeInput = sanitizeText(refCodeRaw, 32, '').toUpperCase();

    // Read settings for referral bonus amount (fallback cleanly if unavailable)
    let referralBonus = DEFAULT_PLATFORM_SETTINGS.referralBonus;
    try {
      const settingsSnap = await getDoc(doc(db, 'settings', 'platform'));
      if (settingsSnap.exists()) {
        referralBonus = Number(settingsSnap.data().referralBonus ?? 15);
      } else if (isOwner) {
        await writeBatch(db)
          .set(doc(db, 'settings', 'platform'), {
            ...DEFAULT_PLATFORM_SETTINGS,
            updatedAt: serverTimestamp(),
          })
          .commit()
          .catch(() => {});
      }
    } catch {
      // Keep default
    }

    if (isOwner) {
      try {
        const coinsCheck = await getDocs(query(collection(db, 'coins'), limit(1)));
        if (coinsCheck.empty) {
          const batch = writeBatch(db);
          for (const c of DEFAULT_COINS) {
            batch.set(doc(db, 'coins', c.id), { ...c, updatedAt: serverTimestamp() });
          }
          await batch.commit();
        }
      } catch {
        // Ignore non-fatal seed failure
      }
    }

    // Lookup optional referrer outside transaction
    let referrerUid: string | null = null;
    let referrerUsername = 'Trader';
    if (refCodeInput) {
      try {
        const refQuery = await getDocs(
          query(collection(db, 'users'), where('referralCode', '==', refCodeInput), limit(1))
        );
        if (!refQuery.empty && refQuery.docs[0].id !== firebaseUser.uid) {
          referrerUid = refQuery.docs[0].id;
          referrerUsername = String(refQuery.docs[0].data().username || 'Trader');
        }
      } catch {
        // Ignore invalid referral lookup
      }
    }

    const userRef = doc(db, 'users', firebaseUser.uid);
    const walletRef = doc(db, 'users', firebaseUser.uid, 'private', 'wallet');
    const adminRef = doc(db, 'admins', firebaseUser.uid);

    let createdNewUser = false;

    const result = await runTransaction(db, async (tx) => {
      const [userSnap, walletSnap, adminSnap] = await Promise.all([
        tx.get(userRef),
        tx.get(walletRef),
        isOwner ? tx.get(adminRef) : Promise.resolve(null),
      ]);

      // Existing user: never overwrite balances or re-apply starting credit
      if (userSnap.exists() && walletSnap.exists()) {
        const userData = userSnap.data();
        const currentRole = String(userData.role || 'user');
        if (isOwner && (currentRole !== 'owner' || !adminSnap?.exists())) {
          tx.update(userRef, { role: 'owner', updatedAt: serverTimestamp() });
          tx.set(adminRef, {
            uid: firebaseUser.uid,
            email,
            role: 'owner',
            createdAt: serverTimestamp(),
          });
        }
        return {
          isNew: false,
          role: isOwner ? 'owner' : currentRole,
          username: String(userData.username || 'Trader'),
        };
      }

      createdNewUser = true;
      const baseUsername = generateUsernameBase(firebaseUser.displayName || '', email, firebaseUser.uid);
      const uniqueUsername = isOwner
        ? 'matteower54'
        : `${baseUsername}_${firebaseUser.uid.slice(0, 4).toLowerCase()}`;
      const myReferralCode = `TX${firebaseUser.uid.slice(0, 6).toUpperCase()}`;

      if (!userSnap.exists()) {
        tx.set(userRef, {
          uid: firebaseUser.uid,
          username: uniqueUsername,
          displayName: firebaseUser.displayName || uniqueUsername,
          avatar: firebaseUser.photoURL || '',
          bio: '',
          role: isOwner ? 'owner' : 'user',
          kycStatus: 'none',
          frozen: false,
          banned: false,
          referralCode: myReferralCode,
          referredBy: referrerUid || '',
          watchlist: ['BTCUSDT', 'ETHUSDT', 'SOLUSDT', 'XAUUSD'],
          following: [],
          stats: {
            totalTrades: 0,
            winningTrades: 0,
            totalProfit: 0,
            bestTrade: 0,
          },
          preferences: {
            currency: 'USD',
            notifications: true,
            theme: 'dark',
            language: 'en',
          },
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      if (!walletSnap.exists()) {
        // Fixed $100 one-time starting bonus enforced by firestore.rules
        tx.set(walletRef, {
          uid: firebaseUser.uid,
          email,
          mainBalance: 100,
          tradeProfitBalance: 0,
          bonusClaimed: true,
          totalDeposited: 0,
          totalWithdrawn: 0,
          updatedAt: serverTimestamp(),
        });

        tx.set(doc(collection(db, 'transactions')), {
          uid: firebaseUser.uid,
          username: uniqueUsername,
          type: 'bonus',
          amount: 100,
          balanceType: 'main',
          status: 'completed',
          note: 'Welcome account starting credit',
          counterpartyUsername: '',
          createdAt: serverTimestamp(),
        });

        tx.set(doc(collection(db, 'notifications')), {
          uid: firebaseUser.uid,
          title: 'Welcome to TomXTrade',
          message: 'Your account is live with $100.00 in your Main Balance.',
          type: 'bonus',
          read: false,
          link: '/wallet',
          createdAt: serverTimestamp(),
        });

        if (referrerUid) {
          const claimRef = doc(db, 'referral_claims', firebaseUser.uid);
          const refWalletRef = doc(db, 'users', referrerUid, 'private', 'wallet');
          tx.set(claimRef, {
            uid: firebaseUser.uid,
            referrerUid,
            bonusAmount: referralBonus,
            createdAt: serverTimestamp(),
          });
          tx.update(refWalletRef, {
            mainBalance: increment(referralBonus),
            lastOpType: 'referral_claim',
            lastOpRef: firebaseUser.uid,
            updatedAt: serverTimestamp(),
          });
          tx.set(doc(collection(db, 'transactions')), {
            uid: referrerUid,
            username: referrerUsername,
            type: 'referral',
            amount: referralBonus,
            balanceType: 'main',
            status: 'completed',
            note: `Referral reward for @${uniqueUsername}`,
            counterpartyUsername: uniqueUsername,
            createdAt: serverTimestamp(),
          });
          tx.set(doc(collection(db, 'notifications')), {
            uid: referrerUid,
            title: 'Referral Bonus Credited',
            message: `You earned $${referralBonus.toFixed(2)} because @${uniqueUsername} joined with your referral link.`,
            type: 'referral',
            read: false,
            link: '/referrals',
            createdAt: serverTimestamp(),
          });
        }
      }

      if (isOwner && !adminSnap?.exists()) {
        tx.set(adminRef, {
          uid: firebaseUser.uid,
          email,
          role: 'owner',
          createdAt: serverTimestamp(),
        });
      }

      return {
        isNew: true,
        role: isOwner ? 'owner' : 'user',
        username: uniqueUsername,
      };
    });

    if (createdNewUser) {
      await pushAdminFeed({
        category: 'signup',
        actorUid: firebaseUser.uid,
        actorUsername: result.username,
        summary: `New trader @${result.username} signed up`,
      });
    }

    return result;
  } catch (err) {
    throw asActionError(err);
  }
}
