'use strict';

/**
 * Sale tickets: every instrument sold with "Mark sold" leaves with work on
 * it for its buyer.
 *
 * POST /inventory/:id/sell calls openForSale() on its own transaction,
 * after handoverStockTickets() has dealt with any stock restoration
 * ticket. If the buyer already has an open Repairs & Restoration ticket on
 * the piece (a stock restoration they kept), that's the work and nothing
 * is opened. Otherwise a new ticket is opened for the buyer, in the
 * Repairs & Restoration category or sub-category picked on the form, at
 * the back of the queue.
 *
 * Unlike the consignment payout ticket this isn't best effort: if the
 * ticket can't be made, the sale isn't saved either, so a sold piece is
 * never left without its ticket.
 *
 * Only Mark sold calls this -- not instrument_record_sale() itself, which
 * the inventory importer and migration 087's backfill also use (old sales
 * shouldn't each open a ticket), and not restorationIntake.confirm(),
 * which opens its own restoration ticket.
 */

const { insertNote } = require('./ticketNotes');
const { categoryChoices, resolveChoice, resolvedFields } = require('./restorationIntake');

// routes/tickets.js pulls in services that pull in this file's callers;
// required at call time (same lazy pattern as consignmentPayouts.js).
const tickets = () => require('../routes/tickets'); // eslint-disable-line global-require

const PARENT_CATEGORY_KEY = 'repairs_restoration';

const money = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;

/**
 * Settle the category before the sale's transaction (resolving reads
 * settings through the pool). Returns the resolved ticket fields, or null
 * when Repairs & Restoration is retired -- then there's nowhere to put the
 * ticket, and the sale goes through without one.
 */
async function prepare(choiceKey) {
  const choices = await categoryChoices();
  if (!choices.length) return null;
  const choice = await resolveChoice(choiceKey || choices[0].key);
  return resolvedFields(choice);
}

/** The buyer's open work ticket on the piece, if it has one. */
async function existingTicket(client, instrumentId, buyerId) {
  const { rows } = await client.query(
    `SELECT id FROM tickets
      WHERE instrument_id = $1 AND customer_id = $2 AND archived = FALSE AND category_key = $3
      ORDER BY id LIMIT 1`,
    [instrumentId, buyerId, PARENT_CATEGORY_KEY],
  );
  return rows[0] || null;
}

/**
 * Open the buyer's ticket for a sale just recorded on `client`'s
 * transaction. Returns { ticket_id, opened } -- opened false when the
 * buyer already had one -- or null when `resolved` is null (feature off).
 */
async function openForSale(client, {
  instrumentId, buyerId, buyerName, soldOn, price, resolved, userId,
}) {
  if (!resolved) return null;
  const have = await existingTicket(client, instrumentId, buyerId);
  if (have) return { ticket_id: have.id, opened: false };

  const t = tickets();
  const { category, subcategory } = resolved;
  const label = (subcategory || category).label;
  const naming = t.namingFor(category, subcategory);
  // The sale already moved the piece to the buyer on this transaction:
  // read it through `client`, and it isn't stock any more.
  const title = (await t.composeTicketTitle(buyerId, instrumentId, naming.template, {
    categoryLabel: label,
    categoryKey: category.key,
    customerName: buyerName,
    stock: false,
    db: client,
  })) || `${label} — ${buyerName}`;

  const ticket = await t.insertTicketRow(client, {
    title,
    customer_id: buyerId,
    instrument_id: instrumentId,
  }, resolved, userId);

  // Authorless: an automated note isn't pushed to the buyer's Xero history.
  await insertNote(client, {
    ticketId: ticket.id,
    body: [
      `Sold${soldOn ? ` ${soldOn}` : ''}${price !== null && price !== undefined ? ` for ${money(price)}` : ''}`
        + ` to ${buyerName}.`,
      'Opened automatically by Mark sold — every sold instrument gets a ticket for its work before it goes out.',
    ].join('\n'),
    createdBy: null,
  });
  return { ticket_id: ticket.id, opened: true };
}

module.exports = { prepare, openForSale };
