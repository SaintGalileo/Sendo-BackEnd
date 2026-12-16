# App update: spendable balance and withdrawal requests

For the vendor and rider apps. The API changes are on backend `cooking-pot`. Read these fields from the API. Do not subtract a pending request again on the device.

## Balance

Merchant earnings (`current_balance` and `currentBalance`) are now the spendable balance: stored balance, minus pending withdrawals, minus pending debit adjustments. The number is never negative.

- `stored_balance` / `storedBalance` is the ledger balance before those holds.
- `pending_withdrawals` / `pendingWithdrawals` is the amount waiting for approval.

Courier earnings use the same rule. `currentBalance` is spendable. `storedBalance` and `pendingWithdrawals` are also returned.

After a request is created, refresh earnings. The balance shown should already be lower. A rejection puts that amount back. The stored balance is debited only when the request is approved, so the amount is subtracted once.

## Request rules

Enforced on both initiate and confirm:

- The amount must be within the spendable balance.
- At most one request with status `pending`.
- At most one non-rejected request per local calendar day. A rejected request does not use that day, so a denial can be retried today.

The merchant day uses `merchants.timezone`, falling back to `Africa/Lagos`. The courier day is always `Africa/Lagos`.

Show the API error text as returned:

- You already have a withdrawal waiting for approval. Wait until it is paid or rejected before requesting another.
- You can request one withdrawal per day. Try again tomorrow.
- Insufficient wallet balance. Available balance: ₦…

## Request log

`GET /api/merchant/withdrawals` and `GET /api/courier/withdrawals` already return the full row. Show the list on the earnings screen and on the request-withdrawal screen:

- Amount, bank name, and account number.
- Status: Pending, Approved, Paid, or Rejected. `approved` and `paid` are different. Do not label both as Paid.
- Request time from `created_at`.
- `rejection_reason` when the status is `rejected`.

Add a short line that a pending request is already deducted from the balance, and that one withdrawal is allowed per day.

## Customer app

No client change for this work. Item prices and delivery fees are calculated on the server. The courier keeps 90% of the delivery fee. Item prices include a separate 10% surge paid by the customer. Vendors are not charged a commission.
