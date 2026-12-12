import { Router } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { db } from '../db/index.js';
import { users } from '../db/schema.js';
import { eq } from 'drizzle-orm';
import { requireAuth, AuthenticatedRequest } from '../middleware/auth.js';
import { getAuthCookieOptions, getJwtSecret } from '../lib/auth-config.js';

const router = Router();
const debugAuth = process.env.DEBUG_AUTH === '1';

router.post('/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password) {
      return res.status(400).json({ error: 'Username and password required' });
    }

    const userResult = await db.select().from(users).where(eq(users.username, username)).limit(1);
    if (userResult.length === 0) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = userResult[0];
    const isMatch = await bcrypt.compare(password, user.password);

    if (!isMatch) {
      if (debugAuth) {
        console.log(`[LOGIN REQUEST] authentication failure: invalid password for user ${username}`);
      }
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign({ id: user.id, username: user.username, role: user.role }, getJwtSecret(), { expiresIn: '7d' });

    const cookieOptions = getAuthCookieOptions(req, 7 * 24 * 60 * 60 * 1000);
    res.cookie('yimly_token', token, cookieOptions);

    if (debugAuth) {
      console.log(`[LOGIN REQUEST] authentication success for user ${username} (secure=${cookieOptions.secure}, sameSite=${cookieOptions.sameSite})`);
    }

    res.json({
      message: 'Logged in successfully',
      user: {
        id: user.id,
        username: user.username,
        role: user.role
      },
      token
    });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ error: 'Login failed' });
  }
});

router.post('/logout', (req, res) => {
  res.clearCookie('yimly_token', getAuthCookieOptions(req));
  res.json({ message: 'Logged out successfully' });
});

router.get('/me', requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.user });
});

export default router;
