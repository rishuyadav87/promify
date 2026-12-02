"use server";

import { revalidatePath } from "next/cache";
import { createClient } from "@/lib/supabase/server";
import {
  notifyCounterOffer,
  notifyOfferResolved,
  notifyDisputeRaised,
  notifyIfDisputeResolved,
} from "@/lib/notifications";
import { ensurePayoutRecord } from "@/lib/payouts";
type ActionState = { error: string | null };

async function resolveParty(campaignId: string) {
  const supabase = createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: "Not authenticated." };

  const { data: campaign } = await supabase
    .from("campaigns")
    .select("id, brand_id, creator_id, status, price")
    .eq("id", campaignId)
    .single();
  if (!campaign) return { error: "Campaign not found." };

  const { data: creatorRow } = await supabase
    .from("creators")
    .select("id")
    .eq("id", campaign.creator_id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (creatorRow) return { supabase, campaign, party: "creator" as const };

  const { data: brandRow } = await supabase
    .from("brands")
    .select("id")
    .eq("id", campaign.brand_id)
    .eq("user_id", user.id)
    .maybeSingle();
  if (brandRow) return { supabase, campaign, party: "brand" as const };

  return { error: "You're not a participant in this campaign." };
}

function revalidateCampaign(id: string) {
  revalidatePath(`/dashboard/creator/campaigns/${id}`);
  revalidatePath(`/dashboard/brand/campaigns/${id}`);
  revalidatePath("/dashboard/creator");
  revalidatePath("/dashboard/brand");
}

export async function counterOffer(
  prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const campaignId = formData.get("campaign_id") as string;
  const amount = Number(formData.get("amount"));
  if (!Number.isFinite(amount) || amount <= 0)
    return { error: "Enter a valid amount." };
  // Sane upper bound — prevents spam/griefing offers with no real ceiling.
  // Adjust if you have legitimate campaigns priced above this.
  if (amount > 10_000_000)
    return { error: "That amount looks too high — please double-check it." };

  const resolved = await resolveParty(campaignId);
  if ("error" in resolved) return { error: resolved.error ?? null };
  const { supabase, campaign, party } = resolved;

  if (campaign.status !== "pending")
    return { error: "This campaign is no longer open for negotiation." };

  const { error } = await supabase.from("campaign_offers").insert({
    campaign_id: campaignId,
    offered_by: party,
    amount: Math.round(amount),
  });
  if (error) return { error: error.message };

  await notifyCounterOffer({
    campaignId,
    brandId: campaign.brand_id,
    creatorId: campaign.creator_id,
    offeredBy: party,
    amount: Math.round(amount),
  });

  revalidateCampaign(campaignId);
  return { error: null };
}

export async function acceptOffer(
  prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const campaignId = formData.get("campaign_id") as string;
  // NOTE: we deliberately do NOT read "amount" from formData here.
  // It used to be trusted directly from a hidden form field, which meant
  // anyone could edit it in devtools (or send a raw request) and accept
  // at any price they chose, since RLS on campaigns only checks that
  // you're a participant — it doesn't constrain the price value. We now
  // always re-read the real latest offer from the database instead.

  const resolved = await resolveParty(campaignId);
  if ("error" in resolved) return { error: resolved.error ?? null };
  const { supabase, campaign, party } = resolved;

  if (campaign.status !== "pending")
    return { error: "This campaign is no longer open for negotiation." };

  const { data: latestOffer } = await supabase
    .from("campaign_offers")
    .select("offered_by, amount")
    .eq("campaign_id", campaignId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!latestOffer) {
    return { error: "No offer to accept yet." };
  }

  if (latestOffer.offered_by === party) {
    return { error: "Waiting for the other side to respond to your offer." };
  }

    const { error } = await supabase
    .from("campaigns")
    .update({ status: "accepted", price: Math.round(latestOffer.amount) })
    .eq("id", campaignId);
  if (error) return { error: error.message };

  await notifyOfferResolved({
    campaignId,
    brandId: campaign.brand_id,
    creatorId: campaign.creator_id,
    actedBy: party,
    status: "accepted",
  });

  revalidateCampaign(campaignId);
  return { error: null };
}
export async function declineCampaign(
  prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const campaignId = formData.get("campaign_id") as string;

  const resolved = await resolveParty(campaignId);
  if ("error" in resolved) return { error: resolved.error ?? null };
 const { supabase, campaign, party } = resolved;

  if (campaign.status !== "pending")
    return { error: "This campaign is no longer open." };

    const { error } = await supabase
    .from("campaigns")
    .update({ status: "declined" })
    .eq("id", campaignId);
  if (error) return { error: error.message };

  await notifyOfferResolved({
    campaignId,
    brandId: campaign.brand_id,
    creatorId: campaign.creator_id,
    actedBy: party,
    status: "declined",
  });

  revalidateCampaign(campaignId);
  return { error: null };
}
export async function submitContent(
  prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const campaignId = formData.get("campaign_id") as string;
  const postUrl = (formData.get("post_url") as string)?.trim();

  if (!postUrl) return { error: "Enter a post URL." };
  try {
    new URL(postUrl);
  } catch {
    return { error: "Enter a valid URL (including https://)." };
  }

  const resolved = await resolveParty(campaignId);
  if ("error" in resolved) return { error: resolved.error ?? null };
  const { supabase, campaign, party } = resolved;

  if (party !== "creator") {
    return { error: "Only the creator can submit content for this campaign." };
  }
  if (campaign.status !== "accepted") {
    return {
      error: "Content can only be submitted once the campaign is accepted.",
    };
  }

  // Same reasoning as the price/status triggers (0009, 0012): the UI
  // already hides the submit form until payment is confirmed
  // (ContentSubmissionPanel), but that alone doesn't stop a direct call
  // to this action. Payment is checked here too, using the same
  // session-scoped client -- RLS already lets a campaign participant
  // read their own payments row, so no service-role client is needed
  // just to check.
  const { data: paidPayment } = await supabase
    .from("payments")
    .select("id")
    .eq("campaign_id", campaignId)
    .eq("status", "paid")
    .maybeSingle();
  if (!paidPayment) {
    return {
      error: "Content can only be submitted after the brand has paid.",
    };
  }

  // Flat 48-hour window for now — no content_type stored yet to vary this by.
  const measurementWindowEndsAt = new Date(
    Date.now() + 48 * 60 * 60 * 1000,
  ).toISOString();

  const { error } = await supabase
    .from("campaigns")
    .update({
      post_url: postUrl,
      status: "content_submitted",
      measurement_window_ends_at: measurementWindowEndsAt,
    })
    .eq("id", campaignId);
  if (error) return { error: error.message };

  revalidateCampaign(campaignId);
  return { error: null };
}

const ACTIVE_STATUSES = [
  "accepted",
  "content_submitted",
  "live",
  "measuring",
] as const;

export async function confirmSatisfaction(
  prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const campaignId = formData.get("campaign_id") as string;

  const resolved = await resolveParty(campaignId);
  if ("error" in resolved) return { error: resolved.error ?? null };
  const { supabase, campaign, party } = resolved;

  if (party !== "brand") {
    return { error: "Only the brand can confirm satisfaction with content." };
  }
  if (!(ACTIVE_STATUSES as readonly string[]).includes(campaign.status)) {
    return { error: "This campaign isn't in a state that can be confirmed." };
  }

  // Guard: a payout record must never be created for a campaign that was
  // never paid. The state machine only allows 'completed' from post-payment
  // statuses in the normal flow, but this is a direct server action that
  // can be called outside of the UI, so we verify here too (same defense-
  // in-depth principle as the submitContent payment check).
  const { data: paidPayment } = await supabase
    .from("payments")
    .select("id")
    .eq("campaign_id", campaignId)
    .eq("status", "paid")
    .maybeSingle();
  if (!paidPayment) {
    return {
      error:
        "This campaign hasn't been paid for yet — payout cannot be released.",
    };
  }

  // Once Razorpay Route is available (see 0023 migration + chat decision
  // on RBI turnover thresholds), this is the natural place to also
  // trigger a real, automatic payout. Until then, this creates the
  // 'pending' record an admin actions manually from
  // /dashboard/admin/payouts.
  const { error } = await supabase
    .from("campaigns")
    .update({ status: "completed" })
    .eq("id", campaignId);
  if (error) return { error: error.message };

  await ensurePayoutRecord(campaignId, campaign.price);

  await notifyIfDisputeResolved({
    campaignId,
    brandId: campaign.brand_id,
    creatorId: campaign.creator_id,
  });

  revalidateCampaign(campaignId);
  return { error: null };
}

export async function openDispute(
  prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const campaignId = formData.get("campaign_id") as string;
  const reason = (formData.get("reason") as string)?.trim();

  if (!reason || reason.length < 10) {
    return {
      error: "Please describe the issue in a bit more detail (10+ characters).",
    };
  }
  if (reason.length > 2000) {
    return { error: "Please keep your description under 2000 characters." };
  }

  const resolved = await resolveParty(campaignId);
  if ("error" in resolved) return { error: resolved.error ?? null };
  const { supabase, campaign } = resolved;

  if (!(ACTIVE_STATUSES as readonly string[]).includes(campaign.status)) {
    return { error: "This campaign isn't in a state that can be disputed." };
  }

  // Guard: disputes only make sense when money is already held. Without a
  // paid payment there is nothing to refund if the brand wins, and
  // ensurePayoutRecord would create a payout for money never collected if
  // the creator won. Check here as the server-side gate — the UI already
  // hides the dispute form until payment is confirmed.
  const { data: paidPayment } = await supabase
    .from("payments")
    .select("id")
    .eq("campaign_id", campaignId)
    .eq("status", "paid")
    .maybeSingle();
  if (!paidPayment) {
    return {
      error:
        "A dispute can only be raised after payment has been confirmed.",
    };
  }

  // Guard: prevent duplicate disputes on the same campaign (double-submit,
  // slow connection, etc.). A single open dispute is all an admin can
  // meaningfully act on at once.
  const { data: existingDispute } = await supabase
    .from("disputes")
    .select("id")
    .eq("campaign_id", campaignId)
    .maybeSingle();
  if (existingDispute) {
    return { error: "A dispute has already been raised on this campaign." };
  }

  // Insert the dispute record first, then move the campaign into
  // 'disputed' -- if the status update fails (e.g. an invalid
  // transition), we'd rather have an orphaned dispute row an admin can
  // still see than a campaign silently stuck disputed with no reason
  // recorded anywhere.
  const { error: disputeError } = await supabase
    .from("disputes")
    .insert({ campaign_id: campaignId, reason });
  if (disputeError) return { error: disputeError.message };

  const { error: statusError } = await supabase
    .from("campaigns")
    .update({ status: "disputed" })
    .eq("id", campaignId);
  if (statusError) return { error: statusError.message };

  await notifyDisputeRaised({
    campaignId,
    brandId: campaign.brand_id,
    creatorId: campaign.creator_id,
    reason,
  });

  revalidateCampaign(campaignId);
  revalidatePath("/dashboard/admin");
  return { error: null };
}

export async function resubmitContent(
  prevState: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const campaignId = formData.get("campaign_id") as string;
  const postUrl = (formData.get("post_url") as string)?.trim();
  if (!postUrl) return { error: "Enter a URL." };
  try {
    new URL(postUrl);
  } catch {
    return { error: "Enter a valid URL (including https://)." };
  }

  const resolved = await resolveParty(campaignId);
  if ("error" in resolved) return { error: resolved.error ?? null };
  const { supabase, campaign, party } = resolved;

  if (party !== "creator") {
    return { error: "Only the creator can resubmit content." };
  }
  if (campaign.status !== "disputed") {
    return { error: "This campaign isn't currently disputed." };
  }

  // Same flat 48-hour window as the first submission (submitContent) --
  // resubmitting restarts it, since the brand needs a fresh window to
  // review the corrected content.
  const measurementWindowEndsAt = new Date(
    Date.now() + 48 * 60 * 60 * 1000,
  ).toISOString();

  const { error } = await supabase
    .from("campaigns")
    .update({
      post_url: postUrl,
      status: "content_submitted",
      measurement_window_ends_at: measurementWindowEndsAt,
    })
    .eq("id", campaignId);
  if (error) return { error: error.message };

  revalidateCampaign(campaignId);
  return { error: null };
}