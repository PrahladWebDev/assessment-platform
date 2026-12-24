/* Usage: npm run admin:password -- admin@example.com "NewStrongPassword"
 *        npm run admin:password -- admin@example.com --disable */
const mongoose = require('mongoose');
const env = require('../config/env');
const User = require('../models/User');

async function main() {
  const [email, password] = process.argv.slice(2);
  if (!email || !password) {
    console.error('Usage: npm run admin:password -- <email> "<new password>" | --disable');
    process.exit(1);
  }

  await mongoose.connect(env.mongoUri);
  const update =
    password === '--disable'
      ? { isActive: false }
      : { isActive: true, passwordHash: await User.hashPassword(password) };
  const user = await User.findOneAndUpdate({ email: email.toLowerCase() }, { $set: update }, { new: true });
  if (!user) {
    console.error('No admin with that email.');
    process.exit(1);
  }
  console.log(user.isActive ? `Password changed for ${user.email}` : `Disabled ${user.email}`);
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
