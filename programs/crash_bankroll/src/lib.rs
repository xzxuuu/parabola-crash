use anchor_lang::prelude::*;
use anchor_lang::solana_program::{
    bpf_loader_upgradeable::get_program_data_address,
    instruction::{get_stack_height, TRANSACTION_LEVEL_STACK_HEIGHT},
    sysvar::slot_hashes,
};
use anchor_lang::system_program::{self, Transfer};
use solana_sha256_hasher::hashv;

// The checked-in fixture remains the default for localnet tests. The devnet
// build uses a separate ID and upgrade keypair, kept out of source control.
#[cfg(not(feature = "devnet"))]
declare_id!("5h1JXxJmqywbq1sPJipTTNWrwje9zPDb7BajcYhGFqEX");
#[cfg(feature = "devnet")]
declare_id!("9gVRGtjJ6kcP7d86Xy9ZdfCNqnKyz79PEANBmbqZogcB");

const BPS: u64 = 10_000;
const HOUSE_RETURN_BPS: u64 = 9_900;
const MAX_CRASH_BPS: u32 = 1_000_000;
const MIN_TARGET_BPS: u32 = 10_103;
const MAX_UTILIZATION_BPS: u64 = 9_000;
const MIN_STAKE: u64 = 10_000_000;
const MAX_STAKE: u64 = 10_000_000_000;
const MAX_BETS_PER_ROUND: u64 = 4_096;
const MIN_LEAD_SLOTS: u64 = 10;
const MAX_LEAD_SLOTS: u64 = 150;
const LP_EXIT_COOLDOWN_SLOTS: u64 = 50;
const MIN_DURATION_SLOTS: u64 = 10;
const MAX_DURATION_SLOTS: u64 = 300;
const ENTROPY_CAPTURE_WINDOW: u64 = 450;
// Keep the round open for the full SlotHashes capture window, then leave a
// reveal interval longer than the engine's 25-second confirmation budget.
const REVEAL_GRACE_SLOTS: u64 = 160;
const MAX_PLAY_SESSION_SLOTS: u64 = 18_000;
const MAX_PLAY_SESSION_WAGER: u64 = 100_000_000_000;
const PLAY_BET_RENT_RECLAIM_SLOTS: u64 = 216_000;
const REFERRAL_FINALITY_DELAY_SLOTS: u64 = 32;
const REFERRAL_V4_FUNDING: u8 = 0;
const REFERRAL_V4_ACTIVE: u8 = 1;
const REFERRAL_V4_CLOSING: u8 = 2;
const REFERRAL_V4_CLOSED: u8 = 3;
const REFERRAL_V4_MAX_OWNERS_PER_EPOCH: u64 = 1_024;
const REFERRAL_V4_AWARD_OPEN: u8 = 0;
const REFERRAL_V4_AWARD_FINALIZED_ZERO: u8 = 1;
const REFERRAL_V4_AWARD_FINALIZED_PAYABLE: u8 = 2;
const REFERRAL_V4_AWARD_CLAIMED: u8 = 3;
const OPEN: u8 = 0;
const REVEALED: u8 = 1;
const CANCELLED: u8 = 2;

#[program]
pub mod crash_bankroll {
    use super::*;

    pub fn initialize_vault(
        ctx: Context<InitializeVault>,
        operator: Pubkey,
        fee_recipient: Pubkey,
        first_seed_commitment: [u8; 32],
        protocol_fee_bps: u16,
    ) -> Result<()> {
        require!(operator != Pubkey::default(), CrashError::InvalidAuthority);
        require!(fee_recipient != Pubkey::default(), CrashError::InvalidAuthority);
        // These accounts later send lamports to/from the vault. Aliasing the
        // vault PDA makes bonding or fee collection impossible and can strand
        // accrued protocol fees behind the NAV exclusion.
        require!(operator != ctx.accounts.vault.key() &&
            fee_recipient != ctx.accounts.vault.key(), CrashError::InvalidAuthority);
        require!(first_seed_commitment != [0; 32], CrashError::InvalidCommitment);
        // At most half of the 1% game edge can be diverted from stakers.
        require!(protocol_fee_bps <= 50, CrashError::InvalidFee);

        let vault = &mut ctx.accounts.vault;
        vault.admin = ctx.accounts.admin.key();
        vault.operator = operator;
        vault.fee_recipient = fee_recipient;
        vault.next_seed_commitment = first_seed_commitment;
        vault.protocol_fee_bps = protocol_fee_bps;
        vault.next_round_id = 0;
        vault.active_round_id = 0;
        vault.total_shares = 0;
        vault.unsettled_stakes = 0;
        vault.reserved_payout = 0;
        vault.operator_bond = 0;
        vault.accrued_fees = 0;
        vault.active = false;
        vault.paused = false;
        vault.chain_requires_rotation = false;
        vault.bump = ctx.bumps.vault;
        Ok(())
    }

    pub fn initialize_exit_guard(ctx: Context<InitializeExitGuard>) -> Result<()> {
        let guard = &mut ctx.accounts.exit_guard;
        guard.vault = ctx.accounts.vault.key();
        // Fresh vaults have no prior exposure. Existing vaults being upgraded
        // receive an initial exit window; an active round's final settlement
        // will move this deadline forward again.
        let slot = Clock::get()?.slot;
        guard.next_round_earliest_slot = if ctx.accounts.vault.next_round_id == 0 {
            slot
        } else {
            checked_add(slot, LP_EXIT_COOLDOWN_SLOTS)?
        };
        guard.bump = ctx.bumps.exit_guard;
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64, min_shares_out: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        require!(ctx.accounts.vault.unsettled_stakes == 0, CrashError::ExposureOpen);
        let vault_info = ctx.accounts.vault.to_account_info();
        let nav_before = vault_nav(&ctx.accounts.vault, &vault_info)?;
        if ctx.accounts.vault.total_shares > 0 {
            require!(nav_before > 0, CrashError::InsolventVault);
        }
        // Symmetric virtual lamport/share absorbs donation-based rounding attacks
        // against an empty or nearly empty vault without changing the initial
        // 1 lamport = 1 share exchange rate.
        let shares = mul_div(
            amount,
            checked_add(ctx.accounts.vault.total_shares, 1)?,
            checked_add(nav_before, 1)?,
        )?;
        require!(shares > 0, CrashError::DustAmount);
        require!(shares >= min_shares_out, CrashError::SlippageExceeded);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.staker.to_account_info(),
                    to: vault_info,
                },
            ),
            amount,
        )?;

        let position = &mut ctx.accounts.position;
        if position.owner == Pubkey::default() {
            position.owner = ctx.accounts.staker.key();
            position.bump = ctx.bumps.position;
        }
        require_keys_eq!(position.owner, ctx.accounts.staker.key(), CrashError::InvalidPosition);
        position.shares = checked_add(position.shares, shares)?;
        ctx.accounts.vault.total_shares = checked_add(ctx.accounts.vault.total_shares, shares)?;
        emit!(DepositEvent { staker: position.owner, amount, shares });
        Ok(())
    }

    pub fn withdraw(ctx: Context<Withdraw>, shares: u64, min_lamports_out: u64) -> Result<()> {
        require!(shares > 0, CrashError::ZeroAmount);
        require!(ctx.accounts.vault.unsettled_stakes == 0, CrashError::ExposureOpen);
        require!(shares <= ctx.accounts.position.shares, CrashError::InsufficientShares);
        let vault_info = ctx.accounts.vault.to_account_info();
        let nav = vault_nav(&ctx.accounts.vault, &vault_info)?;
        let total = ctx.accounts.vault.total_shares;
        require!(total > 0, CrashError::InsolventVault);
        let amount = mul_div(shares, checked_add(nav, 1)?, checked_add(total, 1)?)?;
        require!(amount > 0, CrashError::DustAmount);
        require!(amount >= min_lamports_out, CrashError::SlippageExceeded);

        let nav_after = checked_sub(nav, amount)?;
        require_risk_capacity(
            nav_after,
            ctx.accounts.vault.unsettled_stakes,
            ctx.accounts.vault.reserved_payout,
        )?;
        ctx.accounts.position.shares = checked_sub(ctx.accounts.position.shares, shares)?;
        ctx.accounts.vault.total_shares = checked_sub(total, shares)?;
        transfer_from_vault(&vault_info, &ctx.accounts.staker.to_account_info(), amount)?;
        emit!(WithdrawEvent { staker: ctx.accounts.staker.key(), amount, shares });
        Ok(())
    }

    pub fn fund_operator_bond(ctx: Context<FundOperatorBond>, amount: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.operator.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                },
            ),
            amount,
        )?;
        ctx.accounts.vault.operator_bond = checked_add(ctx.accounts.vault.operator_bond, amount)?;
        Ok(())
    }

    pub fn withdraw_operator_bond(ctx: Context<WithdrawOperatorBond>, amount: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        let vault = &mut ctx.accounts.vault;
        let remaining = checked_sub(vault.operator_bond, amount)?;
        require!(remaining >= vault.reserved_payout, CrashError::BondLocked);
        vault.operator_bond = remaining;
        transfer_from_vault(&vault.to_account_info(), &ctx.accounts.operator.to_account_info(), amount)?;
        Ok(())
    }

    pub fn open_round(
        ctx: Context<OpenRound>,
        round_id: u64,
        start_slot: u64,
        duration_slots: u64,
    ) -> Result<()> {
        let clock = Clock::get()?;
        let vault = &mut ctx.accounts.vault;
        require!(!vault.paused, CrashError::Paused);
        require!(!vault.active, CrashError::RoundAlreadyActive);
        require!(vault.unsettled_stakes == 0, CrashError::ExposureOpen);
        require!(clock.slot >= ctx.accounts.exit_guard.next_round_earliest_slot, CrashError::ExitCooldown);
        require!(!vault.chain_requires_rotation, CrashError::ChainRotationRequired);
        require!(round_id == vault.next_round_id, CrashError::WrongRoundId);
        require!(start_slot >= checked_add(clock.slot, MIN_LEAD_SLOTS)?, CrashError::InvalidStart);
        require!(start_slot <= checked_add(clock.slot, MAX_LEAD_SLOTS)?, CrashError::InvalidStart);
        require!(
            (MIN_DURATION_SLOTS..=MAX_DURATION_SLOTS).contains(&duration_slots),
            CrashError::InvalidDuration
        );
        let round = &mut ctx.accounts.round;
        round.vault = vault.key();
        round.id = round_id;
        round.start_slot = start_slot;
        round.end_slot = checked_add(start_slot, duration_slots)?;
        // The target hash must be produced only after all valid cashout slots.
        checked_add(round.end_slot, 1)?;
        round.seed_commitment = vault.next_seed_commitment;
        round.entropy_hash = [0; 32];
        round.revealed_seed = [0; 32];
        round.crash_bps = 0;
        round.total_stakes = 0;
        round.reserved_payout = 0;
        round.outstanding_bets = 0;
        round.entropy_captured = false;
        round.state = OPEN;
        round.bump = ctx.bumps.round;
        vault.active = true;
        vault.active_round_id = round_id;
        vault.next_round_id = checked_add(round_id, 1)?;
        emit!(RoundOpened { round_id, start_slot, end_slot: round.end_slot, seed_commitment: round.seed_commitment });
        Ok(())
    }

    pub fn place_bet(
        ctx: Context<PlaceBet>,
        nonce: u64,
        stake: u64,
        max_cashout_bps: u32,
    ) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        require!(!vault.paused, CrashError::Paused);
        require!(vault.active && vault.active_round_id == round.id, CrashError::RoundNotActive);
        require!(round.state == OPEN && clock.slot < round.start_slot, CrashError::BettingClosed);
        require!(round.outstanding_bets < MAX_BETS_PER_ROUND, CrashError::RoundBetLimit);
        require!((MIN_STAKE..=MAX_STAKE).contains(&stake), CrashError::InvalidStake);
        require!(
            (MIN_TARGET_BPS..=MAX_CRASH_BPS).contains(&max_cashout_bps),
            CrashError::InvalidTarget
        );
        require!(
            max_cashout_bps <= multiplier_at_slot(round.end_slot - round.start_slot)?,
            CrashError::TargetExceeded
        );
        let max_payout = mul_div(stake, max_cashout_bps as u64, BPS)?;
        let unsettled = checked_add(vault.unsettled_stakes, stake)?;
        let reserved = checked_add(vault.reserved_payout, max_payout)?;
        let nav = vault_nav(vault, &vault.to_account_info())?;
        require_risk_capacity(nav, unsettled, reserved)?;
        require!(vault.operator_bond >= reserved, CrashError::InsufficientBond);

        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.player.to_account_info(),
                    to: vault.to_account_info(),
                },
            ),
            stake,
        )?;
        vault.unsettled_stakes = unsettled;
        vault.reserved_payout = reserved;
        round.total_stakes = checked_add(round.total_stakes, stake)?;
        round.reserved_payout = checked_add(round.reserved_payout, max_payout)?;
        round.outstanding_bets = checked_add(round.outstanding_bets, 1)?;

        let bet = &mut ctx.accounts.bet;
        bet.round = round.key();
        bet.player = ctx.accounts.player.key();
        bet.nonce = nonce;
        bet.stake = stake;
        bet.max_cashout_bps = max_cashout_bps;
        bet.max_payout = max_payout;
        bet.requested_bps = 0;
        bet.cashout_slot = 0;
        bet.payout = 0;
        bet.settled = false;
        bet.bump = ctx.bumps.bet;
        emit!(BetPlaced { round_id: round.id, player: bet.player, nonce, stake, max_cashout_bps });
        Ok(())
    }

    pub fn request_cashout(ctx: Context<RequestCashout>) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let round = &ctx.accounts.round;
        let bet = &mut ctx.accounts.bet;
        require!(round.state == OPEN, CrashError::RoundNotActive);
        require!(clock.slot > round.start_slot && clock.slot <= round.end_slot, CrashError::OutsideFlight);
        require!(bet.requested_bps == 0 && !bet.settled, CrashError::CashoutAlreadyRequested);
        let bps = multiplier_at_slot(clock.slot - round.start_slot)?;
        require!(bps <= bet.max_cashout_bps, CrashError::TargetExceeded);
        bet.requested_bps = bps;
        bet.cashout_slot = clock.slot;
        emit!(CashoutRequested { round_id: round.id, player: bet.player, nonce: bet.nonce, slot: clock.slot, multiplier_bps: bps });
        Ok(())
    }

    pub fn capture_entropy(ctx: Context<CaptureEntropy>) -> Result<()> {
        let clock = Clock::get()?;
        let round = &mut ctx.accounts.round;
        require!(round.state == OPEN, CrashError::RoundNotActive);
        require!(!round.entropy_captured, CrashError::EntropyAlreadyCaptured);
        let entropy_slot = checked_add(round.end_slot, 1)?;
        require!(clock.slot > entropy_slot, CrashError::EntropyNotReady);
        require!(clock.slot <= checked_add(entropy_slot, ENTROPY_CAPTURE_WINDOW)?, CrashError::EntropyExpired);
        let hash = read_slot_hash(&ctx.accounts.slot_hashes.to_account_info(), entropy_slot)?;
        round.entropy_hash = hash;
        round.entropy_captured = true;
        emit!(EntropyCaptured { round_id: round.id, slot: entropy_slot, slot_hash: hash });
        Ok(())
    }

    pub fn reveal_round(ctx: Context<RevealRound>, seed: [u8; 32]) -> Result<()> {
        let clock = Clock::get()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        require!(vault.active && vault.active_round_id == round.id, CrashError::RoundNotActive);
        require!(round.state == OPEN, CrashError::RoundNotActive);
        require!(clock.slot > round.end_slot, CrashError::RoundNotEnded);
        require!(round.entropy_captured, CrashError::EntropyNotCaptured);
        require!(hashv(&[&seed]).to_bytes() == round.seed_commitment, CrashError::InvalidSeed);
        let crash_bps = crash_point(&seed, &round.entropy_hash, round.id);
        round.crash_bps = crash_bps;
        round.revealed_seed = seed;
        round.state = REVEALED;
        vault.next_seed_commitment = seed;
        vault.active = false;
        vault.chain_requires_rotation = false;
        emit!(RoundRevealed { round_id: round.id, seed, entropy_hash: round.entropy_hash, crash_bps });
        Ok(())
    }

    /// The checked argument leaves a durable payout receipt in the signed
    /// transaction message even if event logs are truncated or Bet is closed.
    pub fn settle_bet(ctx: Context<SettleBet>, expected_payout: u64) -> Result<()> {
        require_top_level()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.bet;
        require!(round.state == REVEALED, CrashError::RoundNotRevealed);
        require!(!bet.settled, CrashError::BetAlreadySettled);
        let payout = if bet.requested_bps > 0 && bet.requested_bps <= round.crash_bps {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else {
            0
        };
        require!(payout == expected_payout, CrashError::InvalidExpectedPayout);
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        release_bet_reserve(vault, round, bet)?;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        if payout == 0 {
            vault.accrued_fees = checked_add(
                vault.accrued_fees,
                mul_div(bet.stake, vault.protocol_fee_bps as u64, BPS)?,
            )?;
        } else {
            transfer_from_vault(&vault.to_account_info(), &ctx.accounts.player.to_account_info(), payout)?;
        }
        bet.payout = payout;
        bet.settled = true;
        emit!(BetSettled { round_id: round.id, player: bet.player, nonce: bet.nonce, payout, crash_bps: round.crash_bps });
        Ok(())
    }

    pub fn cancel_round(ctx: Context<CancelRound>) -> Result<()> {
        let clock = Clock::get()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        require!(vault.active && vault.active_round_id == round.id, CrashError::RoundNotActive);
        require!(round.state == OPEN, CrashError::RoundNotActive);
        let entropy_slot = checked_add(round.end_slot, 1)?;
        let capture_deadline = checked_add(entropy_slot, ENTROPY_CAPTURE_WINDOW)?;
        let cancel_deadline = checked_add(capture_deadline, REVEAL_GRACE_SLOTS)?;
        require!(clock.slot > cancel_deadline, CrashError::TimeoutNotReached);
        let slash = round.reserved_payout;
        vault.operator_bond = checked_sub(vault.operator_bond, slash)?;
        round.state = CANCELLED;
        vault.active = false;
        vault.chain_requires_rotation = true;
        emit!(RoundCancelled { round_id: round.id, bond_slashed: slash });
        Ok(())
    }

    pub fn refund_bet(ctx: Context<RefundBet>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.bet;
        require!(round.state == CANCELLED, CrashError::RoundNotCancelled);
        require!(!bet.settled, CrashError::BetAlreadySettled);
        // The operator forfeits the entire round reserve on timeout. A player
        // who already requested cashout can therefore claim that payout even
        // though the hidden crash point was never revealed.
        let payout = if bet.requested_bps > 0 {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else {
            bet.stake
        };
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        release_bet_reserve(vault, round, bet)?;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        transfer_from_vault(&vault.to_account_info(), &ctx.accounts.player.to_account_info(), payout)?;
        bet.payout = payout;
        bet.settled = true;
        emit!(BetRefunded { round_id: round.id, player: bet.player, nonce: bet.nonce, amount: payout });
        Ok(())
    }

    pub fn collect_fees(ctx: Context<CollectFees>, amount: u64) -> Result<()> {
        require_top_level()?;
        require!(amount > 0, CrashError::ZeroAmount);
        let vault = &mut ctx.accounts.vault;
        vault.accrued_fees = checked_sub(vault.accrued_fees, amount)?;
        transfer_from_vault(&vault.to_account_info(), &ctx.accounts.fee_recipient.to_account_info(), amount)?;
        Ok(())
    }

    pub fn set_paused(ctx: Context<AdminVault>, paused: bool) -> Result<()> {
        ctx.accounts.vault.paused = paused;
        Ok(())
    }

    pub fn rotate_seed_chain(ctx: Context<AdminVault>, new_commitment: [u8; 32]) -> Result<()> {
        require!(!ctx.accounts.vault.active, CrashError::RoundAlreadyActive);
        require!(new_commitment != [0; 32], CrashError::InvalidCommitment);
        ctx.accounts.vault.next_seed_commitment = new_commitment;
        ctx.accounts.vault.chain_requires_rotation = false;
        emit!(SeedChainRotated { new_commitment });
        Ok(())
    }

    pub fn close_bet(_ctx: Context<CloseBet>) -> Result<()> {
        Ok(())
    }

    /// Fund a separate player balance and authorize a narrowly scoped browser
    /// signer in one wallet-approved transaction. The delegated signer cannot
    /// withdraw SOL, change its own limits, or act on the LP vault.
    pub fn fund_and_authorize_play(
        ctx: Context<FundAndAuthorizePlay>,
        amount: u64,
        delegate: Pubkey,
        expires_at_slot: u64,
        max_stake: u64,
        max_cumulative_stake: u64,
    ) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        let owner = ctx.accounts.owner.key();
        initialize_play(&mut ctx.accounts.play, owner, ctx.bumps.play)?;
        configure_play_session(
            &mut ctx.accounts.session,
            owner,
            ctx.bumps.session,
            delegate,
            expires_at_slot,
            max_stake,
            max_cumulative_stake,
        )?;
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.play.to_account_info(),
                },
            ),
            amount,
        )?;
        record_play_funding(&mut ctx.accounts.play, amount)?;
        emit!(PlayFunded { owner, play: ctx.accounts.play.key(), amount,
            balance: ctx.accounts.play.balance, deposit_count_after: ctx.accounts.play.deposit_count,
            slot: Clock::get()?.slot });
        emit!(PlaySessionAuthorized { owner, delegate, expires_at_slot, max_stake, max_cumulative_stake });
        Ok(())
    }

    pub fn fund_play(ctx: Context<FundPlay>, amount: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        system_program::transfer(
            CpiContext::new(
                ctx.accounts.system_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner.to_account_info(),
                    to: ctx.accounts.play.to_account_info(),
                },
            ),
            amount,
        )?;
        record_play_funding(&mut ctx.accounts.play, amount)?;
        emit!(PlayFunded { owner: ctx.accounts.owner.key(), play: ctx.accounts.play.key(), amount,
            balance: ctx.accounts.play.balance, deposit_count_after: ctx.accounts.play.deposit_count,
            slot: Clock::get()?.slot });
        Ok(())
    }

    pub fn authorize_play_session(
        ctx: Context<AuthorizePlaySession>,
        delegate: Pubkey,
        expires_at_slot: u64,
        max_stake: u64,
        max_cumulative_stake: u64,
    ) -> Result<()> {
        let owner = ctx.accounts.owner.key();
        configure_play_session(
            &mut ctx.accounts.session,
            owner,
            ctx.bumps.session,
            delegate,
            expires_at_slot,
            max_stake,
            max_cumulative_stake,
        )?;
        emit!(PlaySessionAuthorized { owner, delegate, expires_at_slot, max_stake, max_cumulative_stake });
        Ok(())
    }

    pub fn revoke_play_session(ctx: Context<RevokePlaySession>) -> Result<()> {
        ctx.accounts.session.active = false;
        emit!(PlaySessionRevoked { owner: ctx.accounts.owner.key(), delegate: ctx.accounts.session.delegate });
        Ok(())
    }

    pub fn withdraw_play(ctx: Context<WithdrawPlay>, amount: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        let play = &mut ctx.accounts.play;
        require!(play.balance >= amount, CrashError::InsufficientPlayBalance);
        play.balance = checked_sub(play.balance, amount)?;
        transfer_from_vault(&play.to_account_info(), &ctx.accounts.owner.to_account_info(), amount)?;
        emit!(PlayWithdrawn { owner: ctx.accounts.owner.key(), amount, balance: play.balance });
        Ok(())
    }

    /// One PlayBet PDA per player and round makes repeat-click submissions
    /// idempotent at the program boundary. The sponsor fronts the account rent;
    /// a later permissionless close returns that rent to the saved sponsor.
    pub fn place_play_bet(ctx: Context<PlacePlayBet>, stake: u64, max_cashout_bps: u32) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let play = &mut ctx.accounts.play;
        let session = &mut ctx.accounts.session;
        require!(!vault.paused, CrashError::Paused);
        require!(vault.active && vault.active_round_id == round.id, CrashError::RoundNotActive);
        require!(round.state == OPEN && clock.slot < round.start_slot, CrashError::BettingClosed);
        require!(round.outstanding_bets < MAX_BETS_PER_ROUND, CrashError::RoundBetLimit);
        require!((MIN_STAKE..=MAX_STAKE).contains(&stake), CrashError::InvalidStake);
        require!((MIN_TARGET_BPS..=MAX_CRASH_BPS).contains(&max_cashout_bps), CrashError::InvalidTarget);
        require!(max_cashout_bps <= multiplier_at_slot(round.end_slot - round.start_slot)?, CrashError::TargetExceeded);
        require!(play.balance >= stake, CrashError::InsufficientPlayBalance);
        require_keys_eq!(session.owner, play.owner, CrashError::InvalidPlaySession);
        require_keys_eq!(session.delegate, ctx.accounts.delegate.key(), CrashError::InvalidPlaySession);
        require!(session.active && clock.slot <= session.expires_at_slot &&
            session.expires_at_slot >= round.end_slot, CrashError::PlaySessionExpired);
        require!(stake <= session.max_stake, CrashError::PlaySessionLimit);
        let new_used = checked_add(session.used_stake, stake)?;
        require!(new_used <= session.max_cumulative_stake, CrashError::PlaySessionLimit);

        let max_payout = mul_div(stake, max_cashout_bps as u64, BPS)?;
        let unsettled = checked_add(vault.unsettled_stakes, stake)?;
        let reserved = checked_add(vault.reserved_payout, max_payout)?;
        let nav = vault_nav(vault, &vault.to_account_info())?;
        require_risk_capacity(nav, unsettled, reserved)?;
        require!(vault.operator_bond >= reserved, CrashError::InsufficientBond);

        play.balance = checked_sub(play.balance, stake)?;
        transfer_from_vault(&play.to_account_info(), &vault.to_account_info(), stake)?;
        session.used_stake = new_used;
        vault.unsettled_stakes = unsettled;
        vault.reserved_payout = reserved;
        round.total_stakes = checked_add(round.total_stakes, stake)?;
        round.reserved_payout = checked_add(round.reserved_payout, max_payout)?;
        round.outstanding_bets = checked_add(round.outstanding_bets, 1)?;

        let bet = &mut ctx.accounts.play_bet;
        bet.round = round.key();
        bet.player = play.owner;
        bet.delegate = session.delegate;
        bet.rent_payer = ctx.accounts.sponsor.key();
        bet.stake = stake;
        bet.max_cashout_bps = max_cashout_bps;
        bet.max_payout = max_payout;
        bet.requested_bps = 0;
        bet.cashout_slot = 0;
        bet.payout = 0;
        bet.settled_slot = 0;
        bet.settled = false;
        bet.bump = ctx.bumps.play_bet;
        emit!(PlayBetPlaced { round_id: round.id, player: play.owner, delegate: session.delegate, stake, max_cashout_bps });
        Ok(())
    }

    /// The authorized delegate or the owning wallet may request a cashout.
    /// Only the slot in which this instruction executes determines its quote.
    pub fn request_play_cashout(ctx: Context<RequestPlayCashout>) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let round = &ctx.accounts.round;
        let bet = &mut ctx.accounts.play_bet;
        require!(round.state == OPEN, CrashError::RoundNotActive);
        require!(clock.slot > round.start_slot && clock.slot <= round.end_slot, CrashError::OutsideFlight);
        require!(bet.requested_bps == 0 && !bet.settled, CrashError::CashoutAlreadyRequested);
        let signer = ctx.accounts.authority.key();
        if signer != bet.player {
            let session = &ctx.accounts.session;
            require_keys_eq!(session.owner, bet.player, CrashError::InvalidPlaySession);
            require_keys_eq!(session.delegate, signer, CrashError::InvalidPlaySession);
            require!(session.active && clock.slot <= session.expires_at_slot, CrashError::PlaySessionExpired);
        }
        let bps = multiplier_at_slot(clock.slot - round.start_slot)?;
        require!(bps <= bet.max_cashout_bps, CrashError::TargetExceeded);
        bet.requested_bps = bps;
        bet.cashout_slot = clock.slot;
        emit!(PlayCashoutRequested { round_id: round.id, player: bet.player, slot: clock.slot, multiplier_bps: bps });
        Ok(())
    }

    /// A successful direct call authenticates this payout independently of
    /// transaction logs and subsequent PlayBet rent recovery.
    pub fn settle_play_bet(ctx: Context<SettlePlayBet>, expected_payout: u64) -> Result<()> {
        require_top_level()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.play_bet;
        require!(round.state == REVEALED, CrashError::RoundNotRevealed);
        require!(!bet.settled, CrashError::BetAlreadySettled);
        let payout = if bet.requested_bps > 0 && bet.requested_bps <= round.crash_bps {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else { 0 };
        require!(payout == expected_payout, CrashError::InvalidExpectedPayout);
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        release_play_bet_reserve(vault, round, bet)?;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        if payout == 0 {
            vault.accrued_fees = checked_add(vault.accrued_fees,
                mul_div(bet.stake, vault.protocol_fee_bps as u64, BPS)?)?;
        } else {
            ctx.accounts.play.balance = checked_add(ctx.accounts.play.balance, payout)?;
            transfer_from_vault(&vault.to_account_info(), &ctx.accounts.play.to_account_info(), payout)?;
        }
        bet.payout = payout;
        bet.settled_slot = Clock::get()?.slot;
        bet.settled = true;
        emit!(PlayBetSettled { round_id: round.id, player: bet.player, payout, crash_bps: round.crash_bps });
        Ok(())
    }

    pub fn refund_play_bet(ctx: Context<RefundPlayBet>) -> Result<()> {
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.play_bet;
        require!(round.state == CANCELLED, CrashError::RoundNotCancelled);
        require!(!bet.settled, CrashError::BetAlreadySettled);
        let payout = if bet.requested_bps > 0 {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else { bet.stake };
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        release_play_bet_reserve(vault, round, bet)?;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        ctx.accounts.play.balance = checked_add(ctx.accounts.play.balance, payout)?;
        transfer_from_vault(&vault.to_account_info(), &ctx.accounts.play.to_account_info(), payout)?;
        bet.payout = payout;
        bet.settled_slot = Clock::get()?.slot;
        bet.settled = true;
        emit!(PlayBetRefunded { round_id: round.id, player: bet.player, amount: payout });
        Ok(())
    }

    pub fn close_play_bet(ctx: Context<ClosePlayBet>) -> Result<()> {
        require!(Clock::get()?.slot >= checked_add(ctx.accounts.play_bet.settled_slot, PLAY_BET_RENT_RECLAIM_SLOTS)?,
            CrashError::PlayBetRetention);
        Ok(())
    }

    /// A separately funded promotion budget. The house vault, operator bond,
    /// player balances, and LP shares are never accounts in this instruction.
    pub fn initialize_referral_escrow(
        ctx: Context<InitializeReferralEscrow>,
        campaign_id_hash: [u8; 32],
        policy_hash: [u8; 32],
        starts_at_slot: u64,
        epoch_length_slots: u64,
        per_owner_cap: u64,
        min_award_lamports: u64,
        max_epoch_award: u64,
        budget_cap: u64,
    ) -> Result<()> {
        let current_slot = Clock::get()?.slot;
        require!(campaign_id_hash != [0; 32] && policy_hash != [0; 32], CrashError::InvalidReferralPolicy);
        require!(starts_at_slot > current_slot && epoch_length_slots > 0, CrashError::InvalidReferralPolicy);
        require!(min_award_lamports > 0 && per_owner_cap > 0 && max_epoch_award > 0 && budget_cap > 0,
            CrashError::InvalidReferralPolicy);
        require!(min_award_lamports <= per_owner_cap && min_award_lamports <= max_epoch_award &&
            per_owner_cap <= budget_cap && max_epoch_award <= budget_cap,
            CrashError::InvalidReferralPolicy);
        let escrow = &mut ctx.accounts.escrow;
        escrow.vault = ctx.accounts.vault.key();
        escrow.admin = ctx.accounts.admin.key();
        escrow.promotion_funder = ctx.accounts.vault.fee_recipient;
        escrow.campaign_id_hash = campaign_id_hash;
        escrow.policy_hash = policy_hash;
        escrow.starts_at_slot = starts_at_slot;
        escrow.epoch_length_slots = epoch_length_slots;
        escrow.per_owner_cap = per_owner_cap;
        escrow.min_award_lamports = min_award_lamports;
        escrow.max_epoch_award = max_epoch_award;
        escrow.budget_cap = budget_cap;
        escrow.next_epoch_index = 0;
        escrow.total_funded = 0;
        escrow.available = 0;
        escrow.reserved = 0;
        escrow.total_paid = 0;
        escrow.total_withdrawn = 0;
        escrow.active = false;
        escrow.bump = ctx.bumps.escrow;
        emit!(ReferralEscrowInitialized { escrow: escrow.key(), campaign_id_hash, policy_hash,
            starts_at_slot, epoch_length_slots, per_owner_cap, min_award_lamports,
            max_epoch_award, budget_cap });
        Ok(())
    }

    pub fn fund_referral_escrow(ctx: Context<FundReferralEscrow>, amount: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        let escrow = &mut ctx.accounts.escrow;
        let new_total = checked_add(escrow.total_funded, amount)?;
        require!(new_total <= escrow.budget_cap, CrashError::ReferralBudgetExceeded);
        system_program::transfer(CpiContext::new(ctx.accounts.system_program.to_account_info(),
            Transfer { from: ctx.accounts.funder.to_account_info(), to: escrow.to_account_info() }), amount)?;
        escrow.total_funded = new_total;
        escrow.available = checked_add(escrow.available, amount)?;
        require_referral_escrow_solvent(escrow)?;
        emit!(ReferralEscrowFunded { escrow: escrow.key(), funder: ctx.accounts.funder.key(),
            amount, total_funded: new_total, available: escrow.available });
        Ok(())
    }

    pub fn set_referral_escrow_active(ctx: Context<AdminReferralEscrow>, active: bool) -> Result<()> {
        ctx.accounts.escrow.active = active;
        emit!(ReferralEscrowStatusChanged { escrow: ctx.accounts.escrow.key(), active });
        Ok(())
    }

    /// The admin attests to a complete, finalized off-chain settlement index
    /// and publishes its digest. The program enforces slot order and caps, but
    /// cannot itself reconstruct historical closed Bet accounts or attribution.
    pub fn publish_referral_epoch(
        ctx: Context<PublishReferralEpoch>,
        epoch_index: u64,
        evidence_digest: [u8; 32],
        pool_lamports: u64,
    ) -> Result<()> {
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.active, CrashError::ReferralEscrowInactive);
        require!(epoch_index == escrow.next_epoch_index, CrashError::InvalidReferralEpoch);
        require!(evidence_digest != [0; 32], CrashError::InvalidReferralEvidence);
        require!(pool_lamports <= escrow.max_epoch_award, CrashError::ReferralBudgetExceeded);
        let end_slot = referral_epoch_end(escrow, epoch_index)?;
        require!(Clock::get()?.slot > checked_add(end_slot, REFERRAL_FINALITY_DELAY_SLOTS)?,
            CrashError::ReferralEpochOpen);
        let epoch = &mut ctx.accounts.epoch;
        epoch.escrow = escrow.key();
        epoch.index = epoch_index;
        epoch.end_slot = end_slot;
        epoch.evidence_digest = evidence_digest;
        epoch.pool_lamports = pool_lamports;
        epoch.approved_lamports = 0;
        epoch.bump = ctx.bumps.epoch;
        escrow.next_epoch_index = checked_add(escrow.next_epoch_index, 1)?;
        emit!(ReferralEpochPublished { escrow: escrow.key(), epoch_index, end_slot,
            evidence_digest, pool_lamports });
        Ok(())
    }

    /// The saved award PDA is also its permanent replay tombstone. An upgrade
    /// authority can still change this code; that governance risk is external.
    pub fn approve_referral_award(
        ctx: Context<ApproveReferralAward>,
        epoch_index: u64,
        owner: Pubkey,
        referrer: Pubkey,
        settled_volume_lamports: u64,
        amount: u64,
    ) -> Result<()> {
        require!(owner != Pubkey::default() && referrer != Pubkey::default() && owner != referrer,
            CrashError::InvalidReferralAward);
        require!(settled_volume_lamports > 0 && amount > 0, CrashError::InvalidReferralAward);
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.active, CrashError::ReferralEscrowInactive);
        require!(amount >= escrow.min_award_lamports, CrashError::ReferralAwardBelowMinimum);
        require!(amount <= escrow.available, CrashError::ReferralBudgetExceeded);
        let epoch = &mut ctx.accounts.epoch;
        require!(epoch.index == epoch_index, CrashError::InvalidReferralEpoch);
        require!(ctx.accounts.binding.bound_at_slot < epoch.end_slot,
            CrashError::InvalidReferralBinding);
        epoch.approved_lamports = checked_add(epoch.approved_lamports, amount)?;
        require!(epoch.approved_lamports <= epoch.pool_lamports, CrashError::ReferralBudgetExceeded);
        let owner_total = &mut ctx.accounts.owner_total;
        if owner_total.owner == Pubkey::default() {
            owner_total.escrow = escrow.key();
            owner_total.owner = owner;
            owner_total.bump = ctx.bumps.owner_total;
        }
        require_keys_eq!(owner_total.escrow, escrow.key(), CrashError::InvalidReferralAward);
        require_keys_eq!(owner_total.owner, owner, CrashError::InvalidReferralAward);
        owner_total.approved_lamports = checked_add(owner_total.approved_lamports, amount)?;
        require!(owner_total.approved_lamports <= escrow.per_owner_cap, CrashError::ReferralBudgetExceeded);
        escrow.available = checked_sub(escrow.available, amount)?;
        escrow.reserved = checked_add(escrow.reserved, amount)?;
        require_referral_escrow_solvent(escrow)?;
        let award_hash = hashv(&[
            b"PARABOLA_REFERRAL_AWARD_V1", &escrow.campaign_id_hash, &escrow.policy_hash,
            &epoch_index.to_le_bytes(), owner.as_ref(), referrer.as_ref(),
            &settled_volume_lamports.to_le_bytes(), &amount.to_le_bytes(), &epoch.evidence_digest,
        ]).to_bytes();
        let award = &mut ctx.accounts.award;
        award.escrow = escrow.key();
        award.epoch_index = epoch_index;
        award.owner = owner;
        award.referrer = referrer;
        award.settled_volume_lamports = settled_volume_lamports;
        award.amount = amount;
        award.award_hash = award_hash;
        award.claimed = false;
        award.claimed_slot = 0;
        award.bump = ctx.bumps.award;
        emit!(ReferralAwardApproved { escrow: escrow.key(), award: award.key(), epoch_index,
            owner, referrer, settled_volume_lamports, amount, award_hash });
        Ok(())
    }

    /// Anyone may crank a claim, even after the campaign is paused. Funds can
    /// only reach the immutable referrer pubkey stored in the award account.
    pub fn claim_referral_award(ctx: Context<ClaimReferralAward>) -> Result<()> {
        let escrow = &mut ctx.accounts.escrow;
        let award = &mut ctx.accounts.award;
        require!(!award.claimed, CrashError::ReferralAwardClaimed);
        escrow.reserved = checked_sub(escrow.reserved, award.amount)?;
        escrow.total_paid = checked_add(escrow.total_paid, award.amount)?;
        award.claimed = true;
        award.claimed_slot = Clock::get()?.slot;
        transfer_from_vault(&escrow.to_account_info(), &ctx.accounts.referrer.to_account_info(), award.amount)?;
        require_referral_escrow_solvent(escrow)?;
        emit!(ReferralAwardClaimed { escrow: escrow.key(), award: award.key(),
            epoch_index: award.epoch_index, owner: award.owner, referrer: award.referrer,
            amount: award.amount, award_hash: award.award_hash });
        Ok(())
    }

    /// Only the unreserved campaign surplus can return to its original
    /// configured fee recipient after pausing new approvals. The admin
    /// authorizes but cannot redirect the recipient.
    pub fn withdraw_referral_surplus(ctx: Context<WithdrawReferralSurplus>, amount: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        let escrow = &mut ctx.accounts.escrow;
        require!(!escrow.active, CrashError::ReferralEscrowActive);
        require!(amount <= escrow.available, CrashError::ReferralBudgetExceeded);
        escrow.available = checked_sub(escrow.available, amount)?;
        escrow.total_withdrawn = checked_add(escrow.total_withdrawn, amount)?;
        transfer_from_vault(&escrow.to_account_info(), &ctx.accounts.promotion_funder.to_account_info(), amount)?;
        require_referral_escrow_solvent(escrow)?;
        emit!(ReferralSurplusWithdrawn { escrow: escrow.key(), admin: ctx.accounts.admin.key(),
            promotion_funder: ctx.accounts.promotion_funder.key(),
            amount, available: escrow.available });
        Ok(())
    }

    // V4 is a separate opt-in direct-SOL wager path. V3 game and referral
    // entrypoints, account layouts, and their live/staged artifacts are not
    // changed by these instructions. No V4 award or PlayBalance path exists.
    pub fn initialize_referral_router_v4(ctx: Context<InitializeReferralRouterV4>) -> Result<()> {
        let router = &mut ctx.accounts.router;
        router.vault = ctx.accounts.vault.key();
        router.active_campaign = Pubkey::default();
        router.bump = ctx.bumps.router;
        Ok(())
    }

    pub fn initialize_referral_escrow_v4(
        ctx: Context<InitializeReferralEscrowV4>,
        campaign_id_hash: [u8; 32],
        policy_hash: [u8; 32],
        starts_at_slot: u64,
        epoch_length_slots: u64,
        volume_bps: u16,
        fee_allocation_bps: u16,
        max_epoch_award: u64,
        budget_cap: u64,
        min_award_lamports: u64,
        per_owner_epoch_cap: u64,
        max_owners_per_epoch: u64,
    ) -> Result<()> {
        require!(campaign_id_hash != [0; 32] && policy_hash != [0; 32] &&
            starts_at_slot > Clock::get()?.slot && epoch_length_slots > 0 &&
            volume_bps > 0 && (volume_bps as u64) <= BPS &&
            (fee_allocation_bps as u64) <= BPS && max_epoch_award > 0 &&
            max_epoch_award <= budget_cap && min_award_lamports > 0 &&
            min_award_lamports <= per_owner_epoch_cap &&
            per_owner_epoch_cap <= max_epoch_award &&
            max_owners_per_epoch > 0 &&
            max_owners_per_epoch <= REFERRAL_V4_MAX_OWNERS_PER_EPOCH &&
            min_award_lamports >= Rent::get()?.minimum_balance(0),
            CrashError::InvalidReferralPolicy);
        let escrow = &mut ctx.accounts.escrow;
        escrow.vault = ctx.accounts.vault.key();
        escrow.admin = ctx.accounts.admin.key();
        escrow.promotion_funder = ctx.accounts.vault.fee_recipient;
        escrow.campaign_id_hash = campaign_id_hash;
        escrow.policy_hash = policy_hash;
        escrow.starts_at_slot = starts_at_slot;
        escrow.epoch_length_slots = epoch_length_slots;
        escrow.volume_bps = volume_bps;
        escrow.fee_allocation_bps = fee_allocation_bps;
        escrow.max_epoch_award = max_epoch_award;
        escrow.budget_cap = budget_cap;
        escrow.min_award_lamports = min_award_lamports;
        escrow.per_owner_epoch_cap = per_owner_epoch_cap;
        escrow.max_owners_per_epoch = max_owners_per_epoch;
        escrow.total_funded = 0;
        escrow.available = 0;
        escrow.potential_locked = 0;
        escrow.epoch_pool_locked = 0;
        escrow.award_reserved = 0;
        escrow.total_paid = 0;
        escrow.total_withdrawn = 0;
        escrow.pending_bets = 0;
        escrow.unpublished_wager_epochs = 0;
        escrow.activated_slot = 0;
        escrow.closed_slot = 0;
        escrow.phase = REFERRAL_V4_FUNDING;
        escrow.bump = ctx.bumps.escrow;
        Ok(())
    }

    pub fn open_referral_epoch_v4(ctx: Context<OpenReferralEpochV4>, index: u64) -> Result<()> {
        require_top_level()?;
        let escrow = &ctx.accounts.escrow;
        let slot = Clock::get()?.slot;
        let permitted = if escrow.phase == REFERRAL_V4_FUNDING {
            slot < escrow.starts_at_slot && index == 0
        } else if escrow.phase == REFERRAL_V4_ACTIVE {
            if slot < escrow.starts_at_slot { index == 0 } else {
                let current = checked_sub(slot, escrow.starts_at_slot)? / escrow.epoch_length_slots;
                index == current || index == checked_add(current, 1)?
            }
        } else { false };
        require!(permitted, CrashError::InvalidReferralEpoch);
        let epoch = &mut ctx.accounts.epoch;
        epoch.escrow = escrow.key();
        epoch.index = index;
        epoch.end_slot = referral_v4_epoch_end(escrow, index)?;
        epoch.open_bets = 0;
        epoch.pending_stake = 0;
        epoch.settled_volume = 0;
        epoch.owner_count = 0;
        epoch.finalized_owner_count = 0;
        epoch.unallocated_released = false;
        epoch.earned_fees = 0;
        epoch.gross_reserve = 0;
        epoch.locked_max = 0;
        epoch.pool = 0;
        epoch.remaining_pool = 0;
        epoch.summary_hash = [0; 32];
        epoch.ever_wagered = false;
        epoch.published = false;
        epoch.bump = ctx.bumps.epoch;
        Ok(())
    }

    pub fn fund_referral_escrow_v4(ctx: Context<FundReferralEscrowV4>, amount: u64) -> Result<()> {
        require!(amount > 0, CrashError::ZeroAmount);
        let funder = ctx.accounts.funder.to_account_info();
        require!(funder.owner == &system_program::ID && funder.data_is_empty(),
            CrashError::InvalidAuthority);
        let escrow = &mut ctx.accounts.escrow;
        let new_total = checked_add(escrow.total_funded, amount)?;
        require!(new_total <= escrow.budget_cap, CrashError::ReferralBudgetExceeded);
        system_program::transfer(CpiContext::new(ctx.accounts.system_program.to_account_info(),
            Transfer { from: ctx.accounts.funder.to_account_info(), to: escrow.to_account_info() }), amount)?;
        escrow.total_funded = new_total;
        escrow.available = checked_add(escrow.available, amount)?;
        require_referral_v4_solvent(escrow)
    }

    pub fn activate_referral_escrow_v4(ctx: Context<ActivateReferralEscrowV4>) -> Result<()> {
        let router = &mut ctx.accounts.router;
        let escrow = &mut ctx.accounts.escrow;
        require!(router.active_campaign == Pubkey::default() &&
            escrow.phase == REFERRAL_V4_FUNDING && escrow.total_funded > 0 &&
            Clock::get()?.slot < escrow.starts_at_slot, CrashError::ReferralV4Phase);
        require!(ctx.accounts.epoch.escrow == escrow.key() && ctx.accounts.epoch.index == 0 &&
            ctx.accounts.epoch.end_slot == referral_v4_epoch_end(escrow, 0)? &&
            !ctx.accounts.epoch.published, CrashError::InvalidReferralEpoch);
        escrow.phase = REFERRAL_V4_ACTIVE;
        escrow.activated_slot = Clock::get()?.slot;
        router.active_campaign = escrow.key();
        require_referral_v4_solvent(escrow)
    }

    pub fn close_referral_accrual_v4(ctx: Context<AdminReferralEscrowV4>) -> Result<()> {
        let router = &mut ctx.accounts.router;
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.phase == REFERRAL_V4_ACTIVE && router.active_campaign == escrow.key(),
            CrashError::ReferralV4Phase);
        escrow.phase = REFERRAL_V4_CLOSING;
        escrow.closed_slot = Clock::get()?.slot;
        router.active_campaign = Pubkey::default();
        require_referral_v4_solvent(escrow)
    }

    /// A funded campaign that never activated must have a terminal route,
    /// including when its start slot has already passed. No wager could have
    /// acquired rights in the Funding phase.
    pub fn cancel_unactivated_referral_escrow_v4(
        ctx: Context<CancelUnactivatedReferralEscrowV4>,
    ) -> Result<()> {
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.phase == REFERRAL_V4_FUNDING &&
            escrow.pending_bets == 0 && escrow.unpublished_wager_epochs == 0 &&
            escrow.potential_locked == 0 && escrow.epoch_pool_locked == 0 &&
            escrow.award_reserved == 0 && escrow.total_paid == 0,
            CrashError::ReferralV4Pending);
        escrow.phase = REFERRAL_V4_CLOSED;
        escrow.closed_slot = Clock::get()?.slot;
        require_referral_v4_solvent(escrow)
    }

    /// If activation missed its immutable start slot, no admin signature is
    /// needed to return a never-active campaign's available principal.
    pub fn expire_unactivated_referral_escrow_v4(
        ctx: Context<FinishReferralCloseoutV4>,
    ) -> Result<()> {
        require_top_level()?;
        let escrow = &mut ctx.accounts.escrow;
        require!(Clock::get()?.slot >= escrow.starts_at_slot &&
            escrow.phase == REFERRAL_V4_FUNDING && escrow.pending_bets == 0 &&
            escrow.unpublished_wager_epochs == 0 && escrow.potential_locked == 0 &&
            escrow.epoch_pool_locked == 0 && escrow.award_reserved == 0 &&
            escrow.total_paid == 0, CrashError::ReferralV4Pending);
        escrow.phase = REFERRAL_V4_CLOSED;
        escrow.closed_slot = Clock::get()?.slot;
        require_referral_v4_solvent(escrow)
    }

    /// Anyone can publish the program-computed pool after finality. Archival
    /// attestations are deliberately outside this payout-liveness gate.
    pub fn publish_referral_epoch_v4(
        ctx: Context<PublishReferralEpochV4>, index: u64, expected_pool: u64,
    ) -> Result<()> {
        require_top_level()?;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(escrow.phase == REFERRAL_V4_ACTIVE || escrow.phase == REFERRAL_V4_CLOSING,
            CrashError::ReferralV4Phase);
        require!(epoch.index == index && epoch.ever_wagered && !epoch.published,
            CrashError::InvalidReferralEpoch);
        require!(epoch.open_bets == 0 && epoch.pending_stake == 0,
            CrashError::ReferralV4Pending);
        require!(Clock::get()?.slot > checked_add(epoch.end_slot, REFERRAL_FINALITY_DELAY_SLOTS)?,
            CrashError::ReferralEpochOpen);
        let volume_cap = capped_referral_v4_bps(epoch.settled_volume,
            escrow.volume_bps, escrow.max_epoch_award)?;
        let fee_cap = capped_referral_v4_bps(epoch.earned_fees,
            escrow.fee_allocation_bps, escrow.max_epoch_award)?;
        let pool = volume_cap.min(fee_cap).min(epoch.locked_max);
        require!(pool == expected_pool, CrashError::InvalidExpectedPayout);
        let escrow_key = escrow.key();
        let summary_hash = hashv(&[
            b"PARABOLA_REFERRAL_V4_SUMMARY_V1", escrow_key.as_ref(),
            &index.to_le_bytes(), &epoch.end_slot.to_le_bytes(), &escrow.policy_hash,
            &epoch.settled_volume.to_le_bytes(), &epoch.earned_fees.to_le_bytes(),
            &epoch.locked_max.to_le_bytes(), &pool.to_le_bytes(),
            &epoch.owner_count.to_le_bytes(),
        ]).to_bytes();
        let excess = checked_sub(epoch.locked_max, pool)?;
        escrow.potential_locked = checked_sub(escrow.potential_locked, epoch.locked_max)?;
        escrow.epoch_pool_locked = checked_add(escrow.epoch_pool_locked, pool)?;
        escrow.available = checked_add(escrow.available, excess)?;
        escrow.unpublished_wager_epochs = checked_sub(escrow.unpublished_wager_epochs, 1)?;
        epoch.pool = pool;
        epoch.remaining_pool = pool;
        epoch.summary_hash = summary_hash;
        epoch.published = true;
        require_referral_v4_solvent(escrow)
    }

    /// Anyone may finalize an owner's one-time entitlement from permanent
    /// owner volume and the published cohort totals. No administrator supplies
    /// the recipient, volume, or amount.
    pub fn finalize_owner_award_v4(ctx: Context<FinalizeOwnerAwardV4>) -> Result<()> {
        require_top_level()?;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        let owner_volume = &mut ctx.accounts.owner_volume;
        require!(epoch.published && epoch.open_bets == 0 && epoch.pending_stake == 0 &&
            owner_volume.open_bets == 0 && owner_volume.pending_stake == 0 &&
            owner_volume.status == REFERRAL_V4_AWARD_OPEN &&
            owner_volume.settled_volume <= epoch.settled_volume &&
            owner_volume.earned_fees <= epoch.earned_fees &&
            owner_volume.referrer != Pubkey::default() &&
            owner_volume.referrer != owner_volume.owner,
            CrashError::InvalidReferralAward);
        require!(epoch.finalized_owner_count < epoch.owner_count,
            CrashError::InvalidReferralAward);
        let amount = referral_v4_owner_award(epoch.pool, owner_volume.settled_volume,
            epoch.settled_volume, owner_volume.earned_fees,
            escrow.fee_allocation_bps, escrow.per_owner_epoch_cap,
            escrow.min_award_lamports)?;
        epoch.remaining_pool = checked_sub(epoch.remaining_pool, amount)?;
        escrow.epoch_pool_locked = checked_sub(escrow.epoch_pool_locked, amount)?;
        escrow.award_reserved = checked_add(escrow.award_reserved, amount)?;
        epoch.finalized_owner_count = checked_add(epoch.finalized_owner_count, 1)?;
        owner_volume.award_amount = amount;
        owner_volume.status = if amount == 0 { REFERRAL_V4_AWARD_FINALIZED_ZERO }
            else { REFERRAL_V4_AWARD_FINALIZED_PAYABLE };
        require_referral_v4_solvent(escrow)?;
        emit!(ReferralOwnerAwardFinalizedV4 { escrow: escrow.key(), epoch: epoch.key(),
            owner: owner_volume.owner, referrer: owner_volume.referrer,
            settled_volume: owner_volume.settled_volume, amount });
        Ok(())
    }

    /// Anyone may deliver a finalized award, including after campaign close.
    /// The only destination is the referrer saved at first wager placement.
    pub fn claim_owner_award_v4(ctx: Context<ClaimOwnerAwardV4>) -> Result<()> {
        require_top_level()?;
        let escrow = &mut ctx.accounts.escrow;
        let owner_volume = &mut ctx.accounts.owner_volume;
        require!(ctx.accounts.epoch.published &&
            owner_volume.status == REFERRAL_V4_AWARD_FINALIZED_PAYABLE &&
            owner_volume.award_amount > 0, CrashError::InvalidReferralAward);
        let amount = owner_volume.award_amount;
        escrow.award_reserved = checked_sub(escrow.award_reserved, amount)?;
        escrow.total_paid = checked_add(escrow.total_paid, amount)?;
        owner_volume.status = REFERRAL_V4_AWARD_CLAIMED;
        transfer_from_vault(&escrow.to_account_info(), &ctx.accounts.referrer.to_account_info(), amount)?;
        require_referral_v4_solvent(escrow)?;
        emit!(ReferralOwnerAwardClaimedV4 { escrow: escrow.key(),
            epoch: ctx.accounts.epoch.key(), owner: owner_volume.owner,
            referrer: owner_volume.referrer, amount });
        Ok(())
    }

    /// Once every real owner has a finalization tombstone, only clipped
    /// excess, below-minimum allocations, and floor dust remain here.
    pub fn release_unallocated_epoch_v4(ctx: Context<ReleaseUnallocatedEpochV4>) -> Result<()> {
        require_top_level()?;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(epoch.published && !epoch.unallocated_released &&
            epoch.finalized_owner_count == epoch.owner_count,
            CrashError::ReferralV4Pending);
        let amount = epoch.remaining_pool;
        epoch.remaining_pool = 0;
        epoch.unallocated_released = true;
        escrow.epoch_pool_locked = checked_sub(escrow.epoch_pool_locked, amount)?;
        escrow.available = checked_add(escrow.available, amount)?;
        require_referral_v4_solvent(escrow)?;
        emit!(ReferralEpochRemainderReleasedV4 { escrow: escrow.key(),
            epoch: epoch.key(), amount });
        Ok(())
    }

    pub fn finish_referral_closeout_v4(ctx: Context<FinishReferralCloseoutV4>) -> Result<()> {
        require_top_level()?;
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.phase == REFERRAL_V4_CLOSING, CrashError::ReferralV4Phase);
        require!(escrow.pending_bets == 0 && escrow.unpublished_wager_epochs == 0 &&
            escrow.potential_locked == 0, CrashError::ReferralV4Pending);
        escrow.phase = REFERRAL_V4_CLOSED;
        require_referral_v4_solvent(escrow)
    }

    pub fn withdraw_referral_surplus_v4(ctx: Context<WithdrawReferralSurplusV4>, amount: u64) -> Result<()> {
        require_top_level()?;
        require!(amount > 0, CrashError::ZeroAmount);
        let escrow = &mut ctx.accounts.escrow;
        require!(escrow.phase == REFERRAL_V4_CLOSED && escrow.pending_bets == 0 &&
            escrow.unpublished_wager_epochs == 0 && escrow.potential_locked == 0,
            CrashError::ReferralV4Pending);
        escrow.available = checked_sub(escrow.available, amount)?;
        escrow.total_withdrawn = checked_add(escrow.total_withdrawn, amount)?;
        transfer_from_vault(&escrow.to_account_info(), &ctx.accounts.promotion_funder.to_account_info(), amount)?;
        require_referral_v4_solvent(escrow)
    }

    pub fn place_referral_bet_v4(
        ctx: Context<PlaceReferralBetV4>, nonce: u64, stake: u64, max_cashout_bps: u32,
    ) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(ctx.accounts.router.active_campaign == escrow.key() &&
            escrow.phase == REFERRAL_V4_ACTIVE && clock.slot >= escrow.starts_at_slot &&
            ctx.accounts.binding.bound_at_slot < clock.slot,
            CrashError::ReferralV4Phase);
        let referrer = ctx.accounts.binding.referrer;
        require!(referrer != escrow.key() && referrer != vault.key() &&
            referrer != round.key() && referrer != ctx.accounts.router.key() &&
            referrer != epoch.key() && referrer != ctx.accounts.owner_volume.key() &&
            referrer != ctx.accounts.bet.key(), CrashError::InvalidReferralBinding);
        require!(ctx.accounts.referrer.owner == &system_program::ID &&
            !ctx.accounts.referrer.executable &&
            ctx.accounts.referrer.data_is_empty() &&
            ctx.accounts.referrer.lamports() >= Rent::get()?.minimum_balance(0),
            CrashError::InvalidReferralRecipient);
        let cohort = checked_sub(clock.slot, escrow.starts_at_slot)? / escrow.epoch_length_slots;
        require!(epoch.index == cohort && epoch.end_slot == referral_v4_epoch_end(escrow, cohort)? &&
            !epoch.published, CrashError::InvalidReferralEpoch);
        require!(!vault.paused, CrashError::Paused);
        require!(vault.active && vault.active_round_id == round.id, CrashError::RoundNotActive);
        require!(round.state == OPEN && clock.slot < round.start_slot, CrashError::BettingClosed);
        require!(round.outstanding_bets < MAX_BETS_PER_ROUND, CrashError::RoundBetLimit);
        require!((MIN_STAKE..=MAX_STAKE).contains(&stake), CrashError::InvalidStake);
        require!((MIN_TARGET_BPS..=MAX_CRASH_BPS).contains(&max_cashout_bps), CrashError::InvalidTarget);
        require!(max_cashout_bps <= multiplier_at_slot(round.end_slot - round.start_slot)?,
            CrashError::TargetExceeded);
        let max_payout = mul_div(stake, max_cashout_bps as u64, BPS)?;
        let unsettled = checked_add(vault.unsettled_stakes, stake)?;
        let reserved = checked_add(vault.reserved_payout, max_payout)?;
        let nav = vault_nav(vault, &vault.to_account_info())?;
        require_risk_capacity(nav, unsettled, reserved)?;
        require!(vault.operator_bond >= reserved, CrashError::InsufficientBond);

        let referral_reserve = referral_v4_wager_reserve(stake, escrow.volume_bps)?;
        let new_gross = epoch.gross_reserve.checked_add(referral_reserve as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let new_lock = referral_v4_locked_max(new_gross, escrow.max_epoch_award);
        let delta = checked_sub(new_lock, epoch.locked_max)?;
        require!(delta <= escrow.available, CrashError::ReferralBudgetExceeded);
        let pending = checked_add(escrow.pending_bets, 1)?;
        let open = checked_add(epoch.open_bets, 1)?;
        // Reserve headroom at placement so a valid bet can always move its
        // stake from pending to settled without overflowing the later pro-rata
        // award numerator/denominator (both bounded by u64::MAX).
        let pending_stake = checked_referral_v4_pending_stake(
            epoch.settled_volume, epoch.pending_stake, stake)?;
        let owner_volume = &mut ctx.accounts.owner_volume;
        let first_owner_wager = owner_volume.owner == Pubkey::default();
        if first_owner_wager {
            owner_volume.escrow = escrow.key();
            owner_volume.epoch = epoch.key();
            owner_volume.owner = ctx.accounts.player.key();
            owner_volume.referrer = ctx.accounts.binding.referrer;
            owner_volume.earned_fees = 0;
            owner_volume.award_amount = 0;
            owner_volume.status = REFERRAL_V4_AWARD_OPEN;
            owner_volume.bump = ctx.bumps.owner_volume;
        }
        require!(owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key() &&
            owner_volume.owner == ctx.accounts.player.key() &&
            owner_volume.referrer == ctx.accounts.binding.referrer &&
            owner_volume.status == REFERRAL_V4_AWARD_OPEN, CrashError::InvalidReferralV4);
        let owner_pending_stake = checked_referral_v4_pending_stake(
            owner_volume.settled_volume, owner_volume.pending_stake, stake)?;
        let owner_open_bets = checked_add(owner_volume.open_bets, 1)?;
        let owner_count = if first_owner_wager { checked_add(epoch.owner_count, 1)? }
            else { epoch.owner_count };
        require!(owner_count <= escrow.max_owners_per_epoch,
            CrashError::ReferralV4OwnerLimit);
        let unpublished = if epoch.ever_wagered { escrow.unpublished_wager_epochs }
            else { checked_add(escrow.unpublished_wager_epochs, 1)? };

        system_program::transfer(CpiContext::new(ctx.accounts.system_program.to_account_info(),
            Transfer { from: ctx.accounts.player.to_account_info(), to: vault.to_account_info() }), stake)?;
        vault.unsettled_stakes = unsettled;
        vault.reserved_payout = reserved;
        round.total_stakes = checked_add(round.total_stakes, stake)?;
        round.reserved_payout = checked_add(round.reserved_payout, max_payout)?;
        round.outstanding_bets = checked_add(round.outstanding_bets, 1)?;
        escrow.pending_bets = pending;
        escrow.unpublished_wager_epochs = unpublished;
        escrow.available = checked_sub(escrow.available, delta)?;
        escrow.potential_locked = checked_add(escrow.potential_locked, delta)?;
        epoch.open_bets = open;
        epoch.pending_stake = pending_stake;
        epoch.owner_count = owner_count;
        epoch.gross_reserve = new_gross;
        epoch.locked_max = new_lock;
        epoch.ever_wagered = true;
        owner_volume.pending_stake = owner_pending_stake;
        owner_volume.open_bets = owner_open_bets;

        let bet = &mut ctx.accounts.bet;
        bet.round = round.key();
        bet.player = ctx.accounts.player.key();
        bet.referrer = ctx.accounts.binding.referrer;
        bet.escrow = escrow.key();
        bet.epoch = epoch.key();
        bet.nonce = nonce;
        bet.stake = stake;
        bet.max_cashout_bps = max_cashout_bps;
        bet.max_payout = max_payout;
        bet.requested_bps = 0;
        bet.cashout_slot = 0;
        bet.placed_slot = clock.slot;
        bet.payout = 0;
        bet.referral_reserve = referral_reserve;
        bet.settled = false;
        bet.bump = ctx.bumps.bet;
        require_referral_v4_solvent(escrow)?;
        Ok(())
    }

    pub fn request_referral_cashout_v4(ctx: Context<RequestReferralCashoutV4>) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let round = &ctx.accounts.round;
        let bet = &mut ctx.accounts.bet;
        require!(round.state == OPEN, CrashError::RoundNotActive);
        require!(clock.slot > round.start_slot && clock.slot <= round.end_slot, CrashError::OutsideFlight);
        require!(bet.requested_bps == 0 && !bet.settled, CrashError::CashoutAlreadyRequested);
        let bps = multiplier_at_slot(clock.slot - round.start_slot)?;
        require!(bps <= bet.max_cashout_bps, CrashError::TargetExceeded);
        bet.requested_bps = bps;
        bet.cashout_slot = clock.slot;
        Ok(())
    }

    pub fn settle_referral_bet_v4(ctx: Context<SettleReferralBetV4>, expected_payout: u64) -> Result<()> {
        require_top_level()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.bet;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(round.state == REVEALED, CrashError::RoundNotRevealed);
        require!(!bet.settled && !epoch.published, CrashError::BetAlreadySettled);
        let payout = if bet.requested_bps > 0 && bet.requested_bps <= round.crash_bps {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else { 0 };
        require!(payout == expected_payout, CrashError::InvalidExpectedPayout);
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        let new_settled_volume = epoch.settled_volume.checked_add(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let owner_volume = &mut ctx.accounts.owner_volume;
        require!(owner_volume.referrer == bet.referrer &&
            owner_volume.status == REFERRAL_V4_AWARD_OPEN,
            CrashError::InvalidReferralV4);
        let new_owner_settled_volume = owner_volume.settled_volume.checked_add(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        require!(new_settled_volume <= u64::MAX as u128 &&
            new_owner_settled_volume <= u64::MAX as u128, CrashError::ReferralBudgetExceeded);
        let fee = if payout == 0 { mul_div(bet.stake, vault.protocol_fee_bps as u64, BPS)? }
            else { 0 };
        let new_owner_earned_fees = owner_volume.earned_fees.checked_add(fee as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let new_earned_fees = epoch.earned_fees.checked_add(fee as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        release_v4_bet_reserve(vault, round, bet)?;
        escrow.pending_bets = checked_sub(escrow.pending_bets, 1)?;
        epoch.open_bets = checked_sub(epoch.open_bets, 1)?;
        epoch.pending_stake = epoch.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        epoch.settled_volume = new_settled_volume;
        epoch.earned_fees = new_earned_fees;
        owner_volume.open_bets = checked_sub(owner_volume.open_bets, 1)?;
        owner_volume.pending_stake = owner_volume.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        owner_volume.settled_volume = new_owner_settled_volume;
        owner_volume.earned_fees = new_owner_earned_fees;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        if payout == 0 {
            vault.accrued_fees = checked_add(vault.accrued_fees, fee)?;
        } else {
            transfer_from_vault(&vault.to_account_info(), &ctx.accounts.player.to_account_info(), payout)?;
        }
        bet.payout = payout;
        bet.settled = true;
        require_referral_v4_solvent(escrow)?;
        Ok(())
    }

    pub fn refund_referral_bet_v4(ctx: Context<RefundReferralBetV4>) -> Result<()> {
        require_top_level()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.bet;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(round.state == CANCELLED, CrashError::RoundNotCancelled);
        require!(!bet.settled && !epoch.published, CrashError::BetAlreadySettled);
        let payout = if bet.requested_bps > 0 {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else { bet.stake };
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        let new_gross = epoch.gross_reserve.checked_sub(bet.referral_reserve as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let new_lock = referral_v4_locked_max(new_gross, escrow.max_epoch_award);
        let release = checked_sub(epoch.locked_max, new_lock)?;
        let owner_volume = &mut ctx.accounts.owner_volume;
        require!(owner_volume.referrer == bet.referrer &&
            owner_volume.status == REFERRAL_V4_AWARD_OPEN,
            CrashError::InvalidReferralV4);
        release_v4_bet_reserve(vault, round, bet)?;
        escrow.pending_bets = checked_sub(escrow.pending_bets, 1)?;
        escrow.potential_locked = checked_sub(escrow.potential_locked, release)?;
        escrow.available = checked_add(escrow.available, release)?;
        epoch.open_bets = checked_sub(epoch.open_bets, 1)?;
        epoch.pending_stake = epoch.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        epoch.gross_reserve = new_gross;
        epoch.locked_max = new_lock;
        owner_volume.open_bets = checked_sub(owner_volume.open_bets, 1)?;
        owner_volume.pending_stake = owner_volume.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        transfer_from_vault(&vault.to_account_info(), &ctx.accounts.player.to_account_info(), payout)?;
        bet.payout = payout;
        bet.settled = true;
        require_referral_v4_solvent(escrow)?;
        Ok(())
    }

    pub fn close_referral_bet_v4(_ctx: Context<CloseReferralBetV4>) -> Result<()> {
        require_top_level()?;
        Ok(())
    }

    /// A scoped PlaySession signs the wager, while its saved owner remains the
    /// referral identity. The fee sponsor pays rent but receives no award.
    pub fn place_referral_play_bet_v4(
        ctx: Context<PlaceReferralPlayBetV4>, stake: u64, max_cashout_bps: u32,
    ) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let play = &mut ctx.accounts.play;
        let session = &mut ctx.accounts.session;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(ctx.accounts.router.active_campaign == escrow.key() &&
            escrow.phase == REFERRAL_V4_ACTIVE && clock.slot >= escrow.starts_at_slot &&
            ctx.accounts.binding.bound_at_slot < clock.slot,
            CrashError::ReferralV4Phase);
        let owner = play.owner;
        let referrer = ctx.accounts.binding.referrer;
        require!(referrer != escrow.key() && referrer != vault.key() &&
            referrer != round.key() && referrer != ctx.accounts.router.key() &&
            referrer != epoch.key() && referrer != ctx.accounts.owner_volume.key() &&
            referrer != ctx.accounts.play_bet_v4.key() && referrer != play.key() &&
            referrer != session.key(), CrashError::InvalidReferralBinding);
        require!(ctx.accounts.referrer.owner == &system_program::ID &&
            !ctx.accounts.referrer.executable && ctx.accounts.referrer.data_is_empty() &&
            ctx.accounts.referrer.lamports() >= Rent::get()?.minimum_balance(0),
            CrashError::InvalidReferralRecipient);
        let cohort = checked_sub(clock.slot, escrow.starts_at_slot)? / escrow.epoch_length_slots;
        require!(epoch.index == cohort && epoch.end_slot == referral_v4_epoch_end(escrow, cohort)? &&
            !epoch.published, CrashError::InvalidReferralEpoch);
        require!(!vault.paused, CrashError::Paused);
        require!(vault.active && vault.active_round_id == round.id, CrashError::RoundNotActive);
        require!(round.state == OPEN && clock.slot < round.start_slot, CrashError::BettingClosed);
        require!(round.outstanding_bets < MAX_BETS_PER_ROUND, CrashError::RoundBetLimit);
        require!((MIN_STAKE..=MAX_STAKE).contains(&stake), CrashError::InvalidStake);
        require!((MIN_TARGET_BPS..=MAX_CRASH_BPS).contains(&max_cashout_bps), CrashError::InvalidTarget);
        require!(max_cashout_bps <= multiplier_at_slot(round.end_slot - round.start_slot)?,
            CrashError::TargetExceeded);
        require!(play.balance >= stake, CrashError::InsufficientPlayBalance);
        require_keys_eq!(session.owner, owner, CrashError::InvalidPlaySession);
        require_keys_eq!(session.delegate, ctx.accounts.delegate.key(), CrashError::InvalidPlaySession);
        require!(session.active && clock.slot <= session.expires_at_slot &&
            session.expires_at_slot >= round.end_slot, CrashError::PlaySessionExpired);
        require!(stake <= session.max_stake, CrashError::PlaySessionLimit);
        let new_used = checked_add(session.used_stake, stake)?;
        require!(new_used <= session.max_cumulative_stake, CrashError::PlaySessionLimit);

        let max_payout = mul_div(stake, max_cashout_bps as u64, BPS)?;
        let unsettled = checked_add(vault.unsettled_stakes, stake)?;
        let reserved = checked_add(vault.reserved_payout, max_payout)?;
        let nav = vault_nav(vault, &vault.to_account_info())?;
        require_risk_capacity(nav, unsettled, reserved)?;
        require!(vault.operator_bond >= reserved, CrashError::InsufficientBond);

        let referral_reserve = referral_v4_wager_reserve(stake, escrow.volume_bps)?;
        let new_gross = epoch.gross_reserve.checked_add(referral_reserve as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let new_lock = referral_v4_locked_max(new_gross, escrow.max_epoch_award);
        let delta = checked_sub(new_lock, epoch.locked_max)?;
        require!(delta <= escrow.available, CrashError::ReferralBudgetExceeded);
        let pending = checked_add(escrow.pending_bets, 1)?;
        let open = checked_add(epoch.open_bets, 1)?;
        let pending_stake = checked_referral_v4_pending_stake(
            epoch.settled_volume, epoch.pending_stake, stake)?;
        let owner_volume = &mut ctx.accounts.owner_volume;
        let first_owner_wager = owner_volume.owner == Pubkey::default();
        if first_owner_wager {
            owner_volume.escrow = escrow.key();
            owner_volume.epoch = epoch.key();
            owner_volume.owner = owner;
            owner_volume.referrer = referrer;
            owner_volume.earned_fees = 0;
            owner_volume.award_amount = 0;
            owner_volume.status = REFERRAL_V4_AWARD_OPEN;
            owner_volume.bump = ctx.bumps.owner_volume;
        }
        require!(owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key() &&
            owner_volume.owner == owner && owner_volume.referrer == referrer &&
            owner_volume.status == REFERRAL_V4_AWARD_OPEN, CrashError::InvalidReferralV4);
        let owner_pending_stake = checked_referral_v4_pending_stake(
            owner_volume.settled_volume, owner_volume.pending_stake, stake)?;
        let owner_open_bets = checked_add(owner_volume.open_bets, 1)?;
        let owner_count = if first_owner_wager { checked_add(epoch.owner_count, 1)? }
            else { epoch.owner_count };
        require!(owner_count <= escrow.max_owners_per_epoch, CrashError::ReferralV4OwnerLimit);
        let unpublished = if epoch.ever_wagered { escrow.unpublished_wager_epochs }
            else { checked_add(escrow.unpublished_wager_epochs, 1)? };

        play.balance = checked_sub(play.balance, stake)?;
        transfer_from_vault(&play.to_account_info(), &vault.to_account_info(), stake)?;
        session.used_stake = new_used;
        vault.unsettled_stakes = unsettled;
        vault.reserved_payout = reserved;
        round.total_stakes = checked_add(round.total_stakes, stake)?;
        round.reserved_payout = checked_add(round.reserved_payout, max_payout)?;
        round.outstanding_bets = checked_add(round.outstanding_bets, 1)?;
        escrow.pending_bets = pending;
        escrow.unpublished_wager_epochs = unpublished;
        escrow.available = checked_sub(escrow.available, delta)?;
        escrow.potential_locked = checked_add(escrow.potential_locked, delta)?;
        epoch.open_bets = open;
        epoch.pending_stake = pending_stake;
        epoch.owner_count = owner_count;
        epoch.gross_reserve = new_gross;
        epoch.locked_max = new_lock;
        epoch.ever_wagered = true;
        owner_volume.pending_stake = owner_pending_stake;
        owner_volume.open_bets = owner_open_bets;

        let bet = &mut ctx.accounts.play_bet_v4;
        bet.round = round.key();
        bet.player = owner;
        bet.delegate = session.delegate;
        bet.rent_payer = ctx.accounts.sponsor.key();
        bet.referrer = referrer;
        bet.escrow = escrow.key();
        bet.epoch = epoch.key();
        bet.stake = stake;
        bet.max_cashout_bps = max_cashout_bps;
        bet.max_payout = max_payout;
        bet.requested_bps = 0;
        bet.cashout_slot = 0;
        bet.placed_slot = clock.slot;
        bet.payout = 0;
        bet.referral_reserve = referral_reserve;
        bet.settled_slot = 0;
        bet.settled = false;
        bet.bump = ctx.bumps.play_bet_v4;
        require_referral_v4_solvent(escrow)?;
        Ok(())
    }

    pub fn request_referral_play_cashout_v4(
        ctx: Context<RequestReferralPlayCashoutV4>,
    ) -> Result<()> {
        require_top_level()?;
        let clock = Clock::get()?;
        let round = &ctx.accounts.round;
        let bet = &mut ctx.accounts.play_bet_v4;
        require!(round.state == OPEN, CrashError::RoundNotActive);
        require!(clock.slot > round.start_slot && clock.slot <= round.end_slot, CrashError::OutsideFlight);
        require!(bet.requested_bps == 0 && !bet.settled, CrashError::CashoutAlreadyRequested);
        let signer = ctx.accounts.authority.key();
        if signer != bet.player {
            let session = &ctx.accounts.session;
            require_keys_eq!(session.owner, bet.player, CrashError::InvalidPlaySession);
            require_keys_eq!(session.delegate, signer, CrashError::InvalidPlaySession);
            require!(session.active && clock.slot <= session.expires_at_slot,
                CrashError::PlaySessionExpired);
        }
        let bps = multiplier_at_slot(clock.slot - round.start_slot)?;
        require!(bps <= bet.max_cashout_bps, CrashError::TargetExceeded);
        bet.requested_bps = bps;
        bet.cashout_slot = clock.slot;
        Ok(())
    }

    pub fn settle_referral_play_bet_v4(
        ctx: Context<SettleReferralPlayBetV4>, expected_payout: u64,
    ) -> Result<()> {
        require_top_level()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.play_bet_v4;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(round.state == REVEALED, CrashError::RoundNotRevealed);
        require!(!bet.settled && !epoch.published, CrashError::BetAlreadySettled);
        let payout = if bet.requested_bps > 0 && bet.requested_bps <= round.crash_bps {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else { 0 };
        require!(payout == expected_payout, CrashError::InvalidExpectedPayout);
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        let new_settled_volume = epoch.settled_volume.checked_add(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let owner_volume = &mut ctx.accounts.owner_volume;
        require!(owner_volume.referrer == bet.referrer &&
            owner_volume.status == REFERRAL_V4_AWARD_OPEN, CrashError::InvalidReferralV4);
        let new_owner_settled_volume = owner_volume.settled_volume.checked_add(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        require!(new_settled_volume <= u64::MAX as u128 &&
            new_owner_settled_volume <= u64::MAX as u128, CrashError::ReferralBudgetExceeded);
        let fee = if payout == 0 { mul_div(bet.stake, vault.protocol_fee_bps as u64, BPS)? }
            else { 0 };
        let new_owner_earned_fees = owner_volume.earned_fees.checked_add(fee as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let new_earned_fees = epoch.earned_fees.checked_add(fee as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        release_game_bet_reserve(vault, round, bet.stake, bet.max_payout)?;
        escrow.pending_bets = checked_sub(escrow.pending_bets, 1)?;
        epoch.open_bets = checked_sub(epoch.open_bets, 1)?;
        epoch.pending_stake = epoch.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        epoch.settled_volume = new_settled_volume;
        epoch.earned_fees = new_earned_fees;
        owner_volume.open_bets = checked_sub(owner_volume.open_bets, 1)?;
        owner_volume.pending_stake = owner_volume.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        owner_volume.settled_volume = new_owner_settled_volume;
        owner_volume.earned_fees = new_owner_earned_fees;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        if payout == 0 {
            vault.accrued_fees = checked_add(vault.accrued_fees, fee)?;
        } else {
            ctx.accounts.play.balance = checked_add(ctx.accounts.play.balance, payout)?;
            transfer_from_vault(&vault.to_account_info(), &ctx.accounts.play.to_account_info(), payout)?;
        }
        bet.payout = payout;
        bet.settled_slot = Clock::get()?.slot;
        bet.settled = true;
        require_referral_v4_solvent(escrow)?;
        Ok(())
    }

    pub fn refund_referral_play_bet_v4(ctx: Context<RefundReferralPlayBetV4>) -> Result<()> {
        require_top_level()?;
        let vault = &mut ctx.accounts.vault;
        let round = &mut ctx.accounts.round;
        let bet = &mut ctx.accounts.play_bet_v4;
        let escrow = &mut ctx.accounts.escrow;
        let epoch = &mut ctx.accounts.epoch;
        require!(round.state == CANCELLED, CrashError::RoundNotCancelled);
        require!(!bet.settled && !epoch.published, CrashError::BetAlreadySettled);
        let payout = if bet.requested_bps > 0 {
            mul_div(bet.stake, bet.requested_bps as u64, BPS)?
        } else { bet.stake };
        require!(payout <= bet.max_payout, CrashError::PayoutExceedsReserve);
        let new_gross = epoch.gross_reserve.checked_sub(bet.referral_reserve as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        let new_lock = referral_v4_locked_max(new_gross, escrow.max_epoch_award);
        let release = checked_sub(epoch.locked_max, new_lock)?;
        let owner_volume = &mut ctx.accounts.owner_volume;
        require!(owner_volume.referrer == bet.referrer &&
            owner_volume.status == REFERRAL_V4_AWARD_OPEN, CrashError::InvalidReferralV4);
        release_game_bet_reserve(vault, round, bet.stake, bet.max_payout)?;
        escrow.pending_bets = checked_sub(escrow.pending_bets, 1)?;
        escrow.potential_locked = checked_sub(escrow.potential_locked, release)?;
        escrow.available = checked_add(escrow.available, release)?;
        epoch.open_bets = checked_sub(epoch.open_bets, 1)?;
        epoch.pending_stake = epoch.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        epoch.gross_reserve = new_gross;
        epoch.locked_max = new_lock;
        owner_volume.open_bets = checked_sub(owner_volume.open_bets, 1)?;
        owner_volume.pending_stake = owner_volume.pending_stake.checked_sub(bet.stake as u128)
            .ok_or(error!(CrashError::Arithmetic))?;
        if vault.unsettled_stakes == 0 {
            ctx.accounts.exit_guard.next_round_earliest_slot =
                checked_add(Clock::get()?.slot, LP_EXIT_COOLDOWN_SLOTS)?;
        }
        ctx.accounts.play.balance = checked_add(ctx.accounts.play.balance, payout)?;
        transfer_from_vault(&vault.to_account_info(), &ctx.accounts.play.to_account_info(), payout)?;
        bet.payout = payout;
        bet.settled_slot = Clock::get()?.slot;
        bet.settled = true;
        require_referral_v4_solvent(escrow)?;
        Ok(())
    }

    pub fn close_referral_play_bet_v4(ctx: Context<CloseReferralPlayBetV4>) -> Result<()> {
        require_top_level()?;
        require!(Clock::get()?.slot >= checked_add(ctx.accounts.play_bet_v4.settled_slot,
            PLAY_BET_RENT_RECLAIM_SLOTS)?, CrashError::PlayBetRetention);
        Ok(())
    }

    /// A wallet signs once to set its immutable payable referral relationship.
    /// A URL visit or an off-chain message alone never creates this proof.
    pub fn bind_referrer(ctx: Context<BindReferrer>, referrer: Pubkey) -> Result<()> {
        let owner = ctx.accounts.owner.key();
        require!(referrer != Pubkey::default() && referrer != owner, CrashError::InvalidReferralBinding);
        let binding = &mut ctx.accounts.binding;
        binding.owner = owner;
        binding.referrer = referrer;
        binding.bound_at_slot = Clock::get()?.slot;
        binding.bump = ctx.bumps.binding;
        emit!(ReferrerBound { owner, referrer, bound_at_slot: binding.bound_at_slot });
        Ok(())
    }
}

#[derive(Accounts)]
pub struct InitializeVault<'info> {
    #[account(init, payer = payer, space = 8 + Vault::INIT_SPACE, seeds = [b"vault"], bump)]
    pub vault: Account<'info, Vault>,
    #[account(
        address = get_program_data_address(&crate::ID) @ CrashError::InvalidProgramData,
        constraint = program_data.upgrade_authority_address == Some(admin.key()) @ CrashError::InvalidAuthority
    )]
    pub program_data: Account<'info, ProgramData>,
    pub admin: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeExitGuard<'info> {
    #[account(seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = payer, space = 8 + ExitGuard::INIT_SPACE, seeds = [b"exit_guard", vault.key().as_ref()], bump)]
    pub exit_guard: Account<'info, ExitGuard>,
    #[account(address = vault.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(init_if_needed, payer = staker, space = 8 + Position::INIT_SPACE, seeds = [b"position", staker.key().as_ref()], bump)]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub staker: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"position", staker.key().as_ref()], bump = position.bump, constraint = position.owner == staker.key() @ CrashError::InvalidPosition)]
    pub position: Account<'info, Position>,
    #[account(mut)]
    pub staker: Signer<'info>,
}

#[derive(Accounts)]
pub struct FundOperatorBond<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, address = vault.operator @ CrashError::InvalidAuthority)]
    pub operator: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct WithdrawOperatorBond<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, address = vault.operator @ CrashError::InvalidAuthority)]
    pub operator: Signer<'info>,
}

#[derive(Accounts)]
#[instruction(round_id: u64)]
pub struct OpenRound<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump, constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Account<'info, ExitGuard>,
    #[account(init, payer = operator, space = 8 + Round::INIT_SPACE, seeds = [b"round".as_ref(), &round_id.to_le_bytes()], bump)]
    pub round: Account<'info, Round>,
    #[account(mut, address = vault.operator @ CrashError::InvalidAuthority)]
    pub operator: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct PlaceBet<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump, constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
    #[account(init, payer = player, space = 8 + Bet::INIT_SPACE, seeds = [b"bet", round.key().as_ref(), player.key().as_ref(), &nonce.to_le_bytes()], bump)]
    pub bet: Account<'info, Bet>,
    #[account(mut)]
    pub player: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestCashout<'info> {
    #[account(seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"bet", round.key().as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()], bump = bet.bump, constraint = bet.round == round.key() @ CrashError::InvalidBet)]
    pub bet: Account<'info, Bet>,
    pub player: Signer<'info>,
}

#[derive(Accounts)]
pub struct CaptureEntropy<'info> {
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump)]
    pub round: Account<'info, Round>,
    /// CHECK: constrained to the canonical SlotHashes sysvar address; raw bytes are parsed defensively.
    #[account(address = slot_hashes::ID)]
    pub slot_hashes: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct RevealRound<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump, constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
}

#[derive(Accounts)]
pub struct SettleBet<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump, constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Account<'info, ExitGuard>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump, constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"bet", round.key().as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()], bump = bet.bump, constraint = bet.round == round.key() && bet.player == player.key() @ CrashError::InvalidBet)]
    pub bet: Account<'info, Bet>,
    /// CHECK: payout destination is the immutable player pubkey stored in the bet.
    /// It may have changed owner after placing the wager; requiring SystemAccount
    /// would let a player permanently block settlement and all vault withdrawals.
    #[account(mut)]
    pub player: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CancelRound<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump, constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
}

#[derive(Accounts)]
pub struct RefundBet<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump, constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Account<'info, ExitGuard>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump, constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"bet", round.key().as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()], bump = bet.bump, constraint = bet.round == round.key() && bet.player == player.key() @ CrashError::InvalidBet)]
    pub bet: Account<'info, Bet>,
    /// CHECK: payout destination is the immutable player pubkey stored in the bet.
    /// Any account owner is allowed so the player cannot block a timeout claim.
    #[account(mut)]
    pub player: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CollectFees<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    /// CHECK: constrained to the configured fee recipient pubkey. Owner changes
    /// must not make accrued protocol fees permanently uncollectable.
    #[account(mut, address = vault.fee_recipient @ CrashError::InvalidAuthority)]
    pub fee_recipient: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct AdminVault<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(address = vault.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct CloseBet<'info> {
    #[account(mut, close = player, seeds = [b"bet", bet.round.as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()], bump = bet.bump, constraint = bet.player == player.key() && bet.settled @ CrashError::BetNotSettled)]
    pub bet: Account<'info, Bet>,
    #[account(mut)]
    pub player: Signer<'info>,
}

#[derive(Accounts)]
pub struct FundAndAuthorizePlay<'info> {
    #[account(init_if_needed, payer = owner, space = 8 + PlayAccount::INIT_SPACE,
        seeds = [b"play", owner.key().as_ref()], bump)]
    pub play: Account<'info, PlayAccount>,
    #[account(init_if_needed, payer = owner, space = 8 + PlaySession::INIT_SPACE,
        seeds = [b"play_session", owner.key().as_ref()], bump)]
    pub session: Account<'info, PlaySession>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundPlay<'info> {
    #[account(mut, seeds = [b"play", owner.key().as_ref()], bump = play.bump,
        constraint = play.owner == owner.key() @ CrashError::InvalidPlayAccount)]
    pub play: Account<'info, PlayAccount>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AuthorizePlaySession<'info> {
    #[account(seeds = [b"play", owner.key().as_ref()], bump = play.bump,
        constraint = play.owner == owner.key() @ CrashError::InvalidPlayAccount)]
    pub play: Account<'info, PlayAccount>,
    #[account(init_if_needed, payer = owner, space = 8 + PlaySession::INIT_SPACE,
        seeds = [b"play_session", owner.key().as_ref()], bump)]
    pub session: Account<'info, PlaySession>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RevokePlaySession<'info> {
    #[account(mut, seeds = [b"play_session", owner.key().as_ref()], bump = session.bump,
        constraint = session.owner == owner.key() @ CrashError::InvalidPlaySession)]
    pub session: Account<'info, PlaySession>,
    pub owner: Signer<'info>,
}

#[derive(Accounts)]
pub struct WithdrawPlay<'info> {
    #[account(mut, seeds = [b"play", owner.key().as_ref()], bump = play.bump,
        constraint = play.owner == owner.key() @ CrashError::InvalidPlayAccount)]
    pub play: Account<'info, PlayAccount>,
    #[account(mut)]
    pub owner: Signer<'info>,
}

#[derive(Accounts)]
pub struct PlacePlayBet<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"play", play.owner.as_ref()], bump = play.bump)]
    pub play: Account<'info, PlayAccount>,
    #[account(mut, seeds = [b"play_session", play.owner.as_ref()], bump = session.bump)]
    pub session: Account<'info, PlaySession>,
    #[account(init, payer = sponsor, space = 8 + PlayBet::INIT_SPACE,
        seeds = [b"play_bet", round.key().as_ref(), play.owner.as_ref()], bump)]
    pub play_bet: Account<'info, PlayBet>,
    pub delegate: Signer<'info>,
    #[account(mut)]
    pub sponsor: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestPlayCashout<'info> {
    #[account(seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"play_bet", round.key().as_ref(), play_bet.player.as_ref()],
        bump = play_bet.bump, constraint = play_bet.round == round.key() @ CrashError::InvalidBet)]
    pub play_bet: Account<'info, PlayBet>,
    #[account(seeds = [b"play_session", play_bet.player.as_ref()], bump = session.bump)]
    pub session: Account<'info, PlaySession>,
    pub authority: Signer<'info>,
    #[account(mut)]
    pub sponsor: Signer<'info>,
}

#[derive(Accounts)]
pub struct SettlePlayBet<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump,
        constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Account<'info, ExitGuard>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"play_bet", round.key().as_ref(), play_bet.player.as_ref()],
        bump = play_bet.bump, constraint = play_bet.round == round.key() @ CrashError::InvalidBet)]
    pub play_bet: Account<'info, PlayBet>,
    #[account(mut, seeds = [b"play", play_bet.player.as_ref()], bump = play.bump,
        constraint = play.owner == play_bet.player @ CrashError::InvalidPlayAccount)]
    pub play: Account<'info, PlayAccount>,
}

#[derive(Accounts)]
pub struct RefundPlayBet<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump,
        constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Account<'info, ExitGuard>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"play_bet", round.key().as_ref(), play_bet.player.as_ref()],
        bump = play_bet.bump, constraint = play_bet.round == round.key() @ CrashError::InvalidBet)]
    pub play_bet: Account<'info, PlayBet>,
    #[account(mut, seeds = [b"play", play_bet.player.as_ref()], bump = play.bump,
        constraint = play.owner == play_bet.player @ CrashError::InvalidPlayAccount)]
    pub play: Account<'info, PlayAccount>,
}

#[derive(Accounts)]
pub struct ClosePlayBet<'info> {
    #[account(mut, close = rent_payer,
        seeds = [b"play_bet", play_bet.round.as_ref(), play_bet.player.as_ref()], bump = play_bet.bump,
        constraint = play_bet.settled @ CrashError::BetNotSettled)]
    pub play_bet: Account<'info, PlayBet>,
    /// CHECK: immutable rent payer stored when this account was created.
    #[account(mut, address = play_bet.rent_payer @ CrashError::InvalidAuthority)]
    pub rent_payer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(campaign_id_hash: [u8; 32])]
pub struct InitializeReferralEscrow<'info> {
    #[account(seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = admin, space = 8 + ReferralEscrow::INIT_SPACE,
        seeds = [b"referral_escrow", campaign_id_hash.as_ref()], bump)]
    pub escrow: Account<'info, ReferralEscrow>,
    #[account(mut, address = vault.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundReferralEscrow<'info> {
    #[account(mut, seeds = [b"referral_escrow", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrow>,
    #[account(mut, address = escrow.promotion_funder @ CrashError::InvalidAuthority)]
    pub funder: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct AdminReferralEscrow<'info> {
    #[account(mut, seeds = [b"referral_escrow", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrow>,
    #[account(mut, address = escrow.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct WithdrawReferralSurplus<'info> {
    #[account(mut, seeds = [b"referral_escrow", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrow>,
    #[account(address = escrow.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
    /// CHECK: immutable campaign funder. Any account owner is allowed so a
    /// changed owner cannot strand the unreserved treasury balance.
    #[account(mut, address = escrow.promotion_funder @ CrashError::InvalidAuthority)]
    pub promotion_funder: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(epoch_index: u64)]
pub struct PublishReferralEpoch<'info> {
    #[account(mut, seeds = [b"referral_escrow", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrow>,
    #[account(init, payer = admin, space = 8 + ReferralEpoch::INIT_SPACE,
        seeds = [b"referral_epoch", escrow.key().as_ref(), &epoch_index.to_le_bytes()], bump)]
    pub epoch: Account<'info, ReferralEpoch>,
    #[account(mut, address = escrow.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(epoch_index: u64, owner: Pubkey, referrer: Pubkey)]
pub struct ApproveReferralAward<'info> {
    #[account(mut, seeds = [b"referral_escrow", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrow>,
    #[account(mut, seeds = [b"referral_epoch", escrow.key().as_ref(), &epoch_index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() @ CrashError::InvalidReferralEpoch)]
    pub epoch: Account<'info, ReferralEpoch>,
    #[account(init_if_needed, payer = admin, space = 8 + ReferralOwnerTotal::INIT_SPACE,
        seeds = [b"referral_owner", escrow.key().as_ref(), owner.as_ref()], bump)]
    pub owner_total: Account<'info, ReferralOwnerTotal>,
    #[account(seeds = [b"referral_binding", owner.as_ref()], bump = binding.bump,
        constraint = binding.owner == owner && binding.referrer == referrer @ CrashError::InvalidReferralBinding)]
    pub binding: Account<'info, ReferralBinding>,
    #[account(init, payer = admin, space = 8 + ReferralAward::INIT_SPACE,
        seeds = [b"referral_award", escrow.key().as_ref(), &epoch_index.to_le_bytes(), owner.as_ref()], bump)]
    pub award: Account<'info, ReferralAward>,
    #[account(mut, address = escrow.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ClaimReferralAward<'info> {
    #[account(mut, seeds = [b"referral_escrow", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrow>,
    #[account(mut, seeds = [b"referral_award", escrow.key().as_ref(), &award.epoch_index.to_le_bytes(),
        award.owner.as_ref()], bump = award.bump,
        constraint = award.escrow == escrow.key() @ CrashError::InvalidReferralAward)]
    pub award: Account<'info, ReferralAward>,
    /// CHECK: immutable award referrer; allowing any writable account owner
    /// prevents a recipient owner change from blocking a permissionless claim.
    #[account(mut, address = award.referrer @ CrashError::InvalidReferralAward)]
    pub referrer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct BindReferrer<'info> {
    #[account(init, payer = owner, space = 8 + ReferralBinding::INIT_SPACE,
        seeds = [b"referral_binding", owner.key().as_ref()], bump)]
    pub binding: Account<'info, ReferralBinding>,
    #[account(mut)]
    pub owner: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitializeReferralRouterV4<'info> {
    #[account(seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = payer, space = 8 + ReferralRouterV4::INIT_SPACE,
        seeds = [b"referral_router_v4", vault.key().as_ref()], bump)]
    pub router: Account<'info, ReferralRouterV4>,
    #[account(address = vault.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(campaign_id_hash: [u8; 32])]
pub struct InitializeReferralEscrowV4<'info> {
    #[account(seeds = [b"vault"], bump = vault.bump)]
    pub vault: Account<'info, Vault>,
    #[account(init, payer = payer, space = 8 + ReferralEscrowV4::INIT_SPACE,
        seeds = [b"referral_escrow_v4", campaign_id_hash.as_ref()], bump)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    #[account(address = vault.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
#[instruction(index: u64)]
pub struct OpenReferralEpochV4<'info> {
    #[account(seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    #[account(init, payer = payer, space = 8 + ReferralEpochV4::INIT_SPACE,
        seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &index.to_le_bytes()], bump)]
    pub epoch: Account<'info, ReferralEpochV4>,
    #[account(mut)]
    pub payer: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct FundReferralEscrowV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    #[account(mut, address = escrow.promotion_funder @ CrashError::InvalidAuthority)]
    pub funder: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ActivateReferralEscrowV4<'info> {
    #[account(mut, seeds = [b"referral_router_v4", router.vault.as_ref()], bump = router.bump)]
    pub router: Account<'info, ReferralRouterV4>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = escrow.vault == router.vault @ CrashError::InvalidReferralV4)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    #[account(seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &0u64.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() && epoch.index == 0
            @ CrashError::InvalidReferralEpoch)]
    pub epoch: Account<'info, ReferralEpochV4>,
    #[account(address = escrow.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct AdminReferralEscrowV4<'info> {
    #[account(mut, seeds = [b"referral_router_v4", router.vault.as_ref()], bump = router.bump)]
    pub router: Account<'info, ReferralRouterV4>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = escrow.vault == router.vault @ CrashError::InvalidReferralV4)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    #[account(address = escrow.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct FinishReferralCloseoutV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrowV4>,
}

#[derive(Accounts)]
pub struct CancelUnactivatedReferralEscrowV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    #[account(address = escrow.admin @ CrashError::InvalidAuthority)]
    pub admin: Signer<'info>,
}

#[derive(Accounts)]
pub struct WithdrawReferralSurplusV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    /// CHECK: immutable funder; an owner change must not strand principal.
    #[account(mut, address = escrow.promotion_funder @ CrashError::InvalidAuthority)]
    pub promotion_funder: UncheckedAccount<'info>,
}

#[derive(Accounts)]
#[instruction(index: u64)]
pub struct PublishReferralEpochV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Account<'info, ReferralEscrowV4>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Account<'info, ReferralEpochV4>,
}

#[derive(Accounts)]
pub struct FinalizeOwnerAwardV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(mut, seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
        &epoch.index.to_le_bytes(), owner_volume.owner.as_ref()], bump = owner_volume.bump,
        constraint = owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key()
            @ CrashError::InvalidReferralV4)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
}

#[derive(Accounts)]
pub struct ClaimOwnerAwardV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(mut, seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
        &epoch.index.to_le_bytes(), owner_volume.owner.as_ref()], bump = owner_volume.bump,
        constraint = owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key()
            @ CrashError::InvalidReferralV4)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
    /// CHECK: immutable recipient saved by placement; no caller-chosen address.
    #[account(mut, address = owner_volume.referrer @ CrashError::InvalidReferralAward)]
    pub referrer: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct ReleaseUnallocatedEpochV4<'info> {
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
}

#[derive(Accounts)]
#[instruction(nonce: u64)]
pub struct PlaceReferralBetV4<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Box<Account<'info, Round>>,
    #[account(seeds = [b"referral_router_v4", vault.key().as_ref()], bump = router.bump,
        constraint = router.vault == vault.key() @ CrashError::InvalidReferralV4)]
    pub router: Box<Account<'info, ReferralRouterV4>>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = escrow.vault == vault.key() @ CrashError::InvalidReferralV4)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(seeds = [b"referral_binding", player.key().as_ref()], bump = binding.bump,
        constraint = binding.owner == player.key() && binding.referrer != player.key()
            @ CrashError::InvalidReferralBinding)]
    pub binding: Box<Account<'info, ReferralBinding>>,
    /// CHECK: exact immutable binding recipient; funded System wallet policy
    /// is enforced in the handler before creating any liability.
    #[account(address = binding.referrer @ CrashError::InvalidReferralRecipient)]
    pub referrer: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = player, space = 8 + OwnerEpochVolumeV4::INIT_SPACE,
        seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
            &epoch.index.to_le_bytes(), player.key().as_ref()], bump)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
    #[account(init, payer = player, space = 8 + BetV4::INIT_SPACE,
        seeds = [b"bet_v4", round.key().as_ref(), player.key().as_ref(), &nonce.to_le_bytes()], bump)]
    pub bet: Box<Account<'info, BetV4>>,
    #[account(mut)]
    pub player: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestReferralCashoutV4<'info> {
    #[account(seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"bet_v4", round.key().as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()],
        bump = bet.bump, constraint = bet.round == round.key() && bet.player == player.key() @ CrashError::InvalidBet)]
    pub bet: Account<'info, BetV4>,
    pub player: Signer<'info>,
}

#[derive(Accounts)]
pub struct SettleReferralBetV4<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump,
        constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Box<Account<'info, ExitGuard>>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [b"bet_v4", round.key().as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()],
        bump = bet.bump, constraint = bet.round == round.key() && bet.player == player.key() @ CrashError::InvalidBet)]
    pub bet: Box<Account<'info, BetV4>>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = bet.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() && bet.epoch == epoch.key()
            @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(mut, seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
        &epoch.index.to_le_bytes(), player.key().as_ref()], bump = owner_volume.bump,
        constraint = owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key()
            && owner_volume.owner == player.key() @ CrashError::InvalidReferralV4)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
    /// CHECK: saved payout destination can have any owner.
    #[account(mut)]
    pub player: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct RefundReferralBetV4<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump,
        constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Box<Account<'info, ExitGuard>>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [b"bet_v4", round.key().as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()],
        bump = bet.bump, constraint = bet.round == round.key() && bet.player == player.key() @ CrashError::InvalidBet)]
    pub bet: Box<Account<'info, BetV4>>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = bet.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() && bet.epoch == epoch.key()
            @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(mut, seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
        &epoch.index.to_le_bytes(), player.key().as_ref()], bump = owner_volume.bump,
        constraint = owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key()
            && owner_volume.owner == player.key() @ CrashError::InvalidReferralV4)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
    /// CHECK: saved payout destination can have any owner.
    #[account(mut)]
    pub player: UncheckedAccount<'info>,
}

#[derive(Accounts)]
pub struct CloseReferralBetV4<'info> {
    #[account(mut, close = player, seeds = [b"bet_v4", bet.round.as_ref(), player.key().as_ref(), &bet.nonce.to_le_bytes()],
        bump = bet.bump, constraint = bet.player == player.key() && bet.settled @ CrashError::BetNotSettled)]
    pub bet: Account<'info, BetV4>,
    #[account(mut)]
    pub player: Signer<'info>,
}

#[derive(Accounts)]
pub struct PlaceReferralPlayBetV4<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [b"play", play.owner.as_ref()], bump = play.bump)]
    pub play: Box<Account<'info, PlayAccount>>,
    #[account(mut, seeds = [b"play_session", play.owner.as_ref()], bump = session.bump,
        constraint = session.owner == play.owner @ CrashError::InvalidPlaySession)]
    pub session: Box<Account<'info, PlaySession>>,
    #[account(seeds = [b"referral_router_v4", vault.key().as_ref()], bump = router.bump,
        constraint = router.vault == vault.key() @ CrashError::InvalidReferralV4)]
    pub router: Box<Account<'info, ReferralRouterV4>>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = escrow.vault == vault.key() @ CrashError::InvalidReferralV4)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(seeds = [b"referral_binding", play.owner.as_ref()], bump = binding.bump,
        constraint = binding.owner == play.owner && binding.referrer != play.owner
            @ CrashError::InvalidReferralBinding)]
    pub binding: Box<Account<'info, ReferralBinding>>,
    /// CHECK: immutable binding recipient; funded System wallet checked before liability.
    #[account(address = binding.referrer @ CrashError::InvalidReferralRecipient)]
    pub referrer: UncheckedAccount<'info>,
    #[account(init_if_needed, payer = sponsor, space = 8 + OwnerEpochVolumeV4::INIT_SPACE,
        seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
            &epoch.index.to_le_bytes(), play.owner.as_ref()], bump)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
    #[account(init, payer = sponsor, space = 8 + PlayBetV4::INIT_SPACE,
        seeds = [b"play_bet_v4", round.key().as_ref(), play.owner.as_ref()], bump)]
    pub play_bet_v4: Box<Account<'info, PlayBetV4>>,
    pub delegate: Signer<'info>,
    #[account(mut)]
    pub sponsor: Signer<'info>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct RequestReferralPlayCashoutV4<'info> {
    #[account(seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump)]
    pub round: Account<'info, Round>,
    #[account(mut, seeds = [b"play_bet_v4", round.key().as_ref(), play_bet_v4.player.as_ref()],
        bump = play_bet_v4.bump, constraint = play_bet_v4.round == round.key() @ CrashError::InvalidBet)]
    pub play_bet_v4: Account<'info, PlayBetV4>,
    #[account(seeds = [b"play_session", play_bet_v4.player.as_ref()], bump = session.bump)]
    pub session: Account<'info, PlaySession>,
    pub authority: Signer<'info>,
    #[account(mut)]
    pub sponsor: Signer<'info>,
}

#[derive(Accounts)]
pub struct SettleReferralPlayBetV4<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump,
        constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Box<Account<'info, ExitGuard>>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [b"play_bet_v4", round.key().as_ref(), play_bet_v4.player.as_ref()],
        bump = play_bet_v4.bump, constraint = play_bet_v4.round == round.key() @ CrashError::InvalidBet)]
    pub play_bet_v4: Box<Account<'info, PlayBetV4>>,
    #[account(mut, seeds = [b"play", play_bet_v4.player.as_ref()], bump = play.bump,
        constraint = play.owner == play_bet_v4.player @ CrashError::InvalidPlayAccount)]
    pub play: Box<Account<'info, PlayAccount>>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = play_bet_v4.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() &&
            play_bet_v4.epoch == epoch.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(mut, seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
        &epoch.index.to_le_bytes(), play_bet_v4.player.as_ref()], bump = owner_volume.bump,
        constraint = owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key() &&
            owner_volume.owner == play_bet_v4.player @ CrashError::InvalidReferralV4)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
}

#[derive(Accounts)]
pub struct RefundReferralPlayBetV4<'info> {
    #[account(mut, seeds = [b"vault"], bump = vault.bump)]
    pub vault: Box<Account<'info, Vault>>,
    #[account(mut, seeds = [b"exit_guard", vault.key().as_ref()], bump = exit_guard.bump,
        constraint = exit_guard.vault == vault.key() @ CrashError::InvalidExitGuard)]
    pub exit_guard: Box<Account<'info, ExitGuard>>,
    #[account(mut, seeds = [b"round", &round.id.to_le_bytes()], bump = round.bump,
        constraint = round.vault == vault.key() @ CrashError::InvalidRound)]
    pub round: Box<Account<'info, Round>>,
    #[account(mut, seeds = [b"play_bet_v4", round.key().as_ref(), play_bet_v4.player.as_ref()],
        bump = play_bet_v4.bump, constraint = play_bet_v4.round == round.key() @ CrashError::InvalidBet)]
    pub play_bet_v4: Box<Account<'info, PlayBetV4>>,
    #[account(mut, seeds = [b"play", play_bet_v4.player.as_ref()], bump = play.bump,
        constraint = play.owner == play_bet_v4.player @ CrashError::InvalidPlayAccount)]
    pub play: Box<Account<'info, PlayAccount>>,
    #[account(mut, seeds = [b"referral_escrow_v4", escrow.campaign_id_hash.as_ref()], bump = escrow.bump,
        constraint = play_bet_v4.escrow == escrow.key() @ CrashError::InvalidReferralV4)]
    pub escrow: Box<Account<'info, ReferralEscrowV4>>,
    #[account(mut, seeds = [b"referral_epoch_v4", escrow.key().as_ref(), &epoch.index.to_le_bytes()],
        bump = epoch.bump, constraint = epoch.escrow == escrow.key() &&
            play_bet_v4.epoch == epoch.key() @ CrashError::InvalidReferralV4)]
    pub epoch: Box<Account<'info, ReferralEpochV4>>,
    #[account(mut, seeds = [b"referral_owner_epoch_v4", escrow.key().as_ref(),
        &epoch.index.to_le_bytes(), play_bet_v4.player.as_ref()], bump = owner_volume.bump,
        constraint = owner_volume.escrow == escrow.key() && owner_volume.epoch == epoch.key() &&
            owner_volume.owner == play_bet_v4.player @ CrashError::InvalidReferralV4)]
    pub owner_volume: Box<Account<'info, OwnerEpochVolumeV4>>,
}

#[derive(Accounts)]
pub struct CloseReferralPlayBetV4<'info> {
    #[account(mut, close = rent_payer,
        seeds = [b"play_bet_v4", play_bet_v4.round.as_ref(), play_bet_v4.player.as_ref()],
        bump = play_bet_v4.bump, constraint = play_bet_v4.settled @ CrashError::BetNotSettled)]
    pub play_bet_v4: Account<'info, PlayBetV4>,
    /// CHECK: immutable rent payer stored at account creation.
    #[account(mut, address = play_bet_v4.rent_payer @ CrashError::InvalidAuthority)]
    pub rent_payer: UncheckedAccount<'info>,
}

#[account]
#[derive(InitSpace)]
pub struct Vault {
    pub admin: Pubkey,
    pub operator: Pubkey,
    pub fee_recipient: Pubkey,
    pub next_seed_commitment: [u8; 32],
    pub next_round_id: u64,
    pub active_round_id: u64,
    pub total_shares: u64,
    pub unsettled_stakes: u64,
    pub reserved_payout: u64,
    pub operator_bond: u64,
    pub accrued_fees: u64,
    pub protocol_fee_bps: u16,
    pub active: bool,
    pub paused: bool,
    pub chain_requires_rotation: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ExitGuard {
    pub vault: Pubkey,
    pub next_round_earliest_slot: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Position {
    pub owner: Pubkey,
    pub shares: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Round {
    pub vault: Pubkey,
    pub id: u64,
    pub start_slot: u64,
    pub end_slot: u64,
    pub seed_commitment: [u8; 32],
    pub entropy_hash: [u8; 32],
    pub revealed_seed: [u8; 32],
    pub crash_bps: u32,
    pub total_stakes: u64,
    pub reserved_payout: u64,
    pub outstanding_bets: u64,
    pub entropy_captured: bool,
    pub state: u8,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct Bet {
    pub round: Pubkey,
    pub player: Pubkey,
    pub nonce: u64,
    pub stake: u64,
    pub max_cashout_bps: u32,
    pub max_payout: u64,
    pub requested_bps: u32,
    pub cashout_slot: u64,
    pub payout: u64,
    pub settled: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PlayAccount {
    pub owner: Pubkey,
    /// Spendable player principal and settled winnings. This is never LP NAV.
    pub balance: u64,
    /// Only wallet-signed funding increments these fields; prizes never do.
    pub total_funded: u64,
    pub deposit_count: u64,
    pub first_deposit_slot: u64,
    pub first_deposit_amount: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PlaySession {
    pub owner: Pubkey,
    pub delegate: Pubkey,
    pub expires_at_slot: u64,
    pub max_stake: u64,
    pub max_cumulative_stake: u64,
    pub used_stake: u64,
    pub active: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct PlayBet {
    pub round: Pubkey,
    pub player: Pubkey,
    pub delegate: Pubkey,
    pub rent_payer: Pubkey,
    pub stake: u64,
    pub max_cashout_bps: u32,
    pub max_payout: u64,
    pub requested_bps: u32,
    pub cashout_slot: u64,
    pub payout: u64,
    pub settled_slot: u64,
    pub settled: bool,
    pub bump: u8,
}

/// Separate from legacy PlayBet so pre-upgrade wagers keep their exact ABI.
/// The owner, not the delegate or sponsor, owns all V4 referral volume.
#[account]
#[derive(InitSpace)]
pub struct PlayBetV4 {
    pub round: Pubkey,
    pub player: Pubkey,
    pub delegate: Pubkey,
    pub rent_payer: Pubkey,
    pub referrer: Pubkey,
    pub escrow: Pubkey,
    pub epoch: Pubkey,
    pub stake: u64,
    pub max_cashout_bps: u32,
    pub max_payout: u64,
    pub requested_bps: u32,
    pub cashout_slot: u64,
    pub placed_slot: u64,
    pub payout: u64,
    pub referral_reserve: u64,
    pub settled_slot: u64,
    pub settled: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ReferralEscrow {
    pub vault: Pubkey,
    pub admin: Pubkey,
    pub promotion_funder: Pubkey,
    pub campaign_id_hash: [u8; 32],
    pub policy_hash: [u8; 32],
    pub starts_at_slot: u64,
    pub epoch_length_slots: u64,
    pub per_owner_cap: u64,
    pub min_award_lamports: u64,
    pub max_epoch_award: u64,
    pub budget_cap: u64,
    pub next_epoch_index: u64,
    pub total_funded: u64,
    pub available: u64,
    pub reserved: u64,
    pub total_paid: u64,
    pub total_withdrawn: u64,
    pub active: bool,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ReferralEpoch {
    pub escrow: Pubkey,
    pub index: u64,
    pub end_slot: u64,
    pub evidence_digest: [u8; 32],
    pub pool_lamports: u64,
    pub approved_lamports: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ReferralOwnerTotal {
    pub escrow: Pubkey,
    pub owner: Pubkey,
    pub approved_lamports: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ReferralAward {
    pub escrow: Pubkey,
    pub epoch_index: u64,
    pub owner: Pubkey,
    pub referrer: Pubkey,
    pub settled_volume_lamports: u64,
    pub amount: u64,
    pub award_hash: [u8; 32],
    pub claimed: bool,
    pub claimed_slot: u64,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ReferralBinding {
    pub owner: Pubkey,
    pub referrer: Pubkey,
    pub bound_at_slot: u64,
    pub bump: u8,
}

// V4 is an isolated opt-in direct-SOL path. Legacy Bet/PlayBet accounts and
// instructions retain their exact ABI; they do not create payable volume.
#[account]
#[derive(InitSpace)]
pub struct ReferralRouterV4 {
    pub vault: Pubkey,
    pub active_campaign: Pubkey,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ReferralEscrowV4 {
    pub vault: Pubkey,
    pub admin: Pubkey,
    pub promotion_funder: Pubkey,
    pub campaign_id_hash: [u8; 32],
    pub policy_hash: [u8; 32],
    pub starts_at_slot: u64,
    pub epoch_length_slots: u64,
    pub volume_bps: u16,
    pub fee_allocation_bps: u16,
    pub max_epoch_award: u64,
    pub budget_cap: u64,
    pub min_award_lamports: u64,
    pub per_owner_epoch_cap: u64,
    pub max_owners_per_epoch: u64,
    pub total_funded: u64,
    pub available: u64,
    pub potential_locked: u64,
    pub epoch_pool_locked: u64,
    pub award_reserved: u64,
    pub total_paid: u64,
    pub total_withdrawn: u64,
    pub pending_bets: u64,
    pub unpublished_wager_epochs: u64,
    pub activated_slot: u64,
    pub closed_slot: u64,
    pub phase: u8,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct ReferralEpochV4 {
    pub escrow: Pubkey,
    pub index: u64,
    pub end_slot: u64,
    pub open_bets: u64,
    pub pending_stake: u128,
    pub settled_volume: u128,
    pub owner_count: u64,
    pub finalized_owner_count: u64,
    pub unallocated_released: bool,
    pub earned_fees: u128,
    pub gross_reserve: u128,
    pub locked_max: u64,
    pub pool: u64,
    pub remaining_pool: u64,
    pub summary_hash: [u8; 32],
    pub ever_wagered: bool,
    pub published: bool,
    pub bump: u8,
}

// This PDA is an immutable identity/referrer receipt for every owner who
// actually wagered in a V4 cohort. It intentionally has no close instruction:
// a later award/claim path must keep its finalization tombstone forever.
#[account]
#[derive(InitSpace)]
pub struct OwnerEpochVolumeV4 {
    pub escrow: Pubkey,
    pub epoch: Pubkey,
    pub owner: Pubkey,
    pub referrer: Pubkey,
    pub pending_stake: u128,
    pub settled_volume: u128,
    pub earned_fees: u128,
    pub open_bets: u64,
    pub award_amount: u64,
    /// 0=Open, 1=FinalizedZero, 2=FinalizedPayable, 3=Claimed.
    pub status: u8,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct BetV4 {
    pub round: Pubkey,
    pub player: Pubkey,
    pub referrer: Pubkey,
    pub escrow: Pubkey,
    pub epoch: Pubkey,
    pub nonce: u64,
    pub stake: u64,
    pub max_cashout_bps: u32,
    pub max_payout: u64,
    pub requested_bps: u32,
    pub cashout_slot: u64,
    pub placed_slot: u64,
    pub payout: u64,
    pub referral_reserve: u64,
    pub settled: bool,
    pub bump: u8,
}

#[event]
pub struct DepositEvent { pub staker: Pubkey, pub amount: u64, pub shares: u64 }
#[event]
pub struct WithdrawEvent { pub staker: Pubkey, pub amount: u64, pub shares: u64 }
#[event]
pub struct RoundOpened { pub round_id: u64, pub start_slot: u64, pub end_slot: u64, pub seed_commitment: [u8; 32] }
#[event]
pub struct BetPlaced { pub round_id: u64, pub player: Pubkey, pub nonce: u64, pub stake: u64, pub max_cashout_bps: u32 }
#[event]
pub struct CashoutRequested { pub round_id: u64, pub player: Pubkey, pub nonce: u64, pub slot: u64, pub multiplier_bps: u32 }
#[event]
pub struct EntropyCaptured { pub round_id: u64, pub slot: u64, pub slot_hash: [u8; 32] }
#[event]
pub struct RoundRevealed { pub round_id: u64, pub seed: [u8; 32], pub entropy_hash: [u8; 32], pub crash_bps: u32 }
#[event]
pub struct RoundCancelled { pub round_id: u64, pub bond_slashed: u64 }
#[event]
pub struct BetSettled { pub round_id: u64, pub player: Pubkey, pub nonce: u64, pub payout: u64, pub crash_bps: u32 }
#[event]
pub struct BetRefunded { pub round_id: u64, pub player: Pubkey, pub nonce: u64, pub amount: u64 }
#[event]
pub struct SeedChainRotated { pub new_commitment: [u8; 32] }
#[event]
pub struct PlayFunded {
    pub owner: Pubkey,
    pub play: Pubkey,
    pub amount: u64,
    pub balance: u64,
    pub deposit_count_after: u64,
    pub slot: u64,
}
#[event]
pub struct PlayWithdrawn { pub owner: Pubkey, pub amount: u64, pub balance: u64 }
#[event]
pub struct PlaySessionAuthorized {
    pub owner: Pubkey,
    pub delegate: Pubkey,
    pub expires_at_slot: u64,
    pub max_stake: u64,
    pub max_cumulative_stake: u64,
}
#[event]
pub struct PlaySessionRevoked { pub owner: Pubkey, pub delegate: Pubkey }
#[event]
pub struct PlayBetPlaced { pub round_id: u64, pub player: Pubkey, pub delegate: Pubkey, pub stake: u64, pub max_cashout_bps: u32 }
#[event]
pub struct PlayCashoutRequested { pub round_id: u64, pub player: Pubkey, pub slot: u64, pub multiplier_bps: u32 }
#[event]
pub struct PlayBetSettled { pub round_id: u64, pub player: Pubkey, pub payout: u64, pub crash_bps: u32 }
#[event]
pub struct PlayBetRefunded { pub round_id: u64, pub player: Pubkey, pub amount: u64 }
#[event]
pub struct ReferralEscrowInitialized {
    pub escrow: Pubkey, pub campaign_id_hash: [u8; 32], pub policy_hash: [u8; 32],
    pub starts_at_slot: u64, pub epoch_length_slots: u64, pub per_owner_cap: u64,
    pub min_award_lamports: u64,
    pub max_epoch_award: u64, pub budget_cap: u64,
}
#[event]
pub struct ReferralEscrowFunded { pub escrow: Pubkey, pub funder: Pubkey, pub amount: u64,
    pub total_funded: u64, pub available: u64 }
#[event]
pub struct ReferralEscrowStatusChanged { pub escrow: Pubkey, pub active: bool }
#[event]
pub struct ReferralEpochPublished { pub escrow: Pubkey, pub epoch_index: u64, pub end_slot: u64,
    pub evidence_digest: [u8; 32], pub pool_lamports: u64 }
#[event]
pub struct ReferralAwardApproved { pub escrow: Pubkey, pub award: Pubkey, pub epoch_index: u64,
    pub owner: Pubkey, pub referrer: Pubkey, pub settled_volume_lamports: u64, pub amount: u64,
    pub award_hash: [u8; 32] }
#[event]
pub struct ReferralAwardClaimed { pub escrow: Pubkey, pub award: Pubkey, pub epoch_index: u64,
    pub owner: Pubkey, pub referrer: Pubkey, pub amount: u64, pub award_hash: [u8; 32] }
#[event]
pub struct ReferralSurplusWithdrawn { pub escrow: Pubkey, pub admin: Pubkey, pub amount: u64,
    pub promotion_funder: Pubkey, pub available: u64 }
#[event]
pub struct ReferrerBound { pub owner: Pubkey, pub referrer: Pubkey, pub bound_at_slot: u64 }
#[event]
pub struct ReferralOwnerAwardFinalizedV4 {
    pub escrow: Pubkey, pub epoch: Pubkey, pub owner: Pubkey, pub referrer: Pubkey,
    pub settled_volume: u128, pub amount: u64,
}
#[event]
pub struct ReferralOwnerAwardClaimedV4 {
    pub escrow: Pubkey, pub epoch: Pubkey, pub owner: Pubkey, pub referrer: Pubkey,
    pub amount: u64,
}
#[event]
pub struct ReferralEpochRemainderReleasedV4 {
    pub escrow: Pubkey, pub epoch: Pubkey, pub amount: u64,
}

#[error_code]
pub enum CrashError {
    #[msg("Arithmetic overflow or underflow")] Arithmetic,
    #[msg("Amount must be positive")] ZeroAmount,
    #[msg("Amount rounds down to zero shares or lamports")] DustAmount,
    #[msg("Vault has no positive staker equity")] InsolventVault,
    #[msg("Staking is closed until outstanding bets settle or refund")] ExposureOpen,
    #[msg("LP exit window is still open; the next round must wait")] ExitCooldown,
    #[msg("Insufficient staker shares")] InsufficientShares,
    #[msg("Position owner mismatch")] InvalidPosition,
    #[msg("Authority mismatch")] InvalidAuthority,
    #[msg("ProgramData account does not belong to this upgradeable program")] InvalidProgramData,
    #[msg("Protocol fee exceeds the allowed maximum")] InvalidFee,
    #[msg("Vault is paused")] Paused,
    #[msg("A round is already active")] RoundAlreadyActive,
    #[msg("Round ID is not the next sequential ID")] WrongRoundId,
    #[msg("Round start is too soon")] InvalidStart,
    #[msg("Round duration is outside allowed bounds")] InvalidDuration,
    #[msg("Round is not active")] RoundNotActive,
    #[msg("Betting is closed")] BettingClosed,
    #[msg("Stake is outside allowed bounds")] InvalidStake,
    #[msg("Round has reached its maximum number of bets")] RoundBetLimit,
    #[msg("Cashout ceiling is outside allowed bounds")] InvalidTarget,
    #[msg("Worst-case exposure exceeds bankroll limit")] RiskLimit,
    #[msg("Operator bond does not cover outstanding maximum payouts")] InsufficientBond,
    #[msg("Operator bond is locked by open bets")] BondLocked,
    #[msg("Cashout must be requested during flight")] OutsideFlight,
    #[msg("Cashout was already requested")] CashoutAlreadyRequested,
    #[msg("Cashout exceeds this bet's chosen ceiling")] TargetExceeded,
    #[msg("Entropy cannot yet be captured")] EntropyNotReady,
    #[msg("Entropy capture window has expired")] EntropyExpired,
    #[msg("Entropy has already been captured")] EntropyAlreadyCaptured,
    #[msg("Target slot hash is unavailable")] SlotHashMissing,
    #[msg("Malformed SlotHashes sysvar data")] MalformedSlotHashes,
    #[msg("Round has not ended")] RoundNotEnded,
    #[msg("Future-slot entropy was not captured")] EntropyNotCaptured,
    #[msg("Revealed seed does not match commitment")] InvalidSeed,
    #[msg("Seed commitment is invalid")] InvalidCommitment,
    #[msg("Cancelled round requires an explicit seed-chain rotation")] ChainRotationRequired,
    #[msg("Round is not revealed")] RoundNotRevealed,
    #[msg("Bet has already been settled")] BetAlreadySettled,
    #[msg("Payout exceeds reserved maximum")] PayoutExceedsReserve,
    #[msg("Round timeout has not elapsed")] TimeoutNotReached,
    #[msg("Round was not cancelled")] RoundNotCancelled,
    #[msg("Round account mismatch")] InvalidRound,
    #[msg("Exit guard account mismatch")] InvalidExitGuard,
    #[msg("Bet account mismatch")] InvalidBet,
    #[msg("Bet is not settled")] BetNotSettled,
    #[msg("Exchange-rate output is below the signed minimum")] SlippageExceeded,
    #[msg("Player balance account is invalid")] InvalidPlayAccount,
    #[msg("Player session account or delegate is invalid")] InvalidPlaySession,
    #[msg("Player balance is insufficient")] InsufficientPlayBalance,
    #[msg("Play session authorization has expired or was revoked")] PlaySessionExpired,
    #[msg("Play session wager limit was exceeded")] PlaySessionLimit,
    #[msg("Play session parameters are invalid")] InvalidPlaySessionLimits,
    #[msg("The play bet proof is still in its rent-retention period")] PlayBetRetention,
    #[msg("Referral campaign policy is invalid")] InvalidReferralPolicy,
    #[msg("Referral campaign escrow is paused")] ReferralEscrowInactive,
    #[msg("Referral campaign escrow must be paused to withdraw surplus")] ReferralEscrowActive,
    #[msg("Referral campaign budget or cap exceeded")] ReferralBudgetExceeded,
    #[msg("Referral award is below the immutable minimum")] ReferralAwardBelowMinimum,
    #[msg("Referral epoch is not yet closed and finality-delayed")] ReferralEpochOpen,
    #[msg("Referral epoch proof is invalid")] InvalidReferralEvidence,
    #[msg("Referral epoch account is invalid")] InvalidReferralEpoch,
    #[msg("Referral award account or recipient is invalid")] InvalidReferralAward,
    #[msg("Referral award has already been claimed")] ReferralAwardClaimed,
    #[msg("Referral escrow has insufficient separately funded lamports")] ReferralEscrowInsolvent,
    #[msg("Referral binding is invalid")] InvalidReferralBinding,
    #[msg("This game action must be a transaction-level instruction")] CpiNotSupported,
    #[msg("Expected payout does not match the program-computed payout")] InvalidExpectedPayout,
    #[msg("V4 referral account or cohort does not match the wager")] InvalidReferralV4,
    #[msg("V4 referral campaign is not in the required phase")] ReferralV4Phase,
    #[msg("V4 referral campaign still has open wager or epoch liability")] ReferralV4Pending,
    #[msg("V4 referral epoch has already been published")] ReferralV4Published,
    #[msg("V4 referral cohort has reached its maximum accountable wager volume")] ReferralV4VolumeLimit,
    #[msg("V4 referral cohort has reached its configured owner count limit")] ReferralV4OwnerLimit,
    #[msg("V4 referral recipient must be an existing writable System wallet")] InvalidReferralRecipient,
}

fn is_top_level() -> bool { get_stack_height() == TRANSACTION_LEVEL_STACK_HEIGHT }

fn require_top_level() -> Result<()> {
    require!(is_top_level(), CrashError::CpiNotSupported);
    Ok(())
}

fn checked_add(a: u64, b: u64) -> Result<u64> { a.checked_add(b).ok_or(error!(CrashError::Arithmetic)) }
fn checked_sub(a: u64, b: u64) -> Result<u64> { a.checked_sub(b).ok_or(error!(CrashError::Arithmetic)) }

fn referral_epoch_end(escrow: &ReferralEscrow, epoch_index: u64) -> Result<u64> {
    let epoch_count = checked_add(epoch_index, 1)?;
    let slots = epoch_count.checked_mul(escrow.epoch_length_slots)
        .ok_or(error!(CrashError::Arithmetic))?;
    checked_sub(checked_add(escrow.starts_at_slot, slots)?, 1)
}

fn require_referral_escrow_solvent(escrow: &Account<ReferralEscrow>) -> Result<()> {
    let accounting = checked_add(checked_add(escrow.available, escrow.reserved)?,
        checked_add(escrow.total_paid, escrow.total_withdrawn)?)?;
    require!(accounting == escrow.total_funded, CrashError::ReferralEscrowInsolvent);
    let rent = Rent::get()?.minimum_balance(8 + ReferralEscrow::INIT_SPACE);
    let required = checked_add(rent, checked_add(escrow.available, escrow.reserved)?)?;
    require!(escrow.to_account_info().lamports() >= required, CrashError::ReferralEscrowInsolvent);
    Ok(())
}

fn referral_v4_epoch_end(escrow: &ReferralEscrowV4, index: u64) -> Result<u64> {
    let count = checked_add(index, 1)?;
    let slots = count.checked_mul(escrow.epoch_length_slots)
        .ok_or(error!(CrashError::Arithmetic))?;
    checked_sub(checked_add(escrow.starts_at_slot, slots)?, 1)
}

fn referral_v4_wager_reserve(stake: u64, volume_bps: u16) -> Result<u64> {
    let numerator = (stake as u128).checked_mul(volume_bps as u128)
        .ok_or(error!(CrashError::Arithmetic))?;
    u64::try_from((numerator + BPS as u128 - 1) / BPS as u128)
        .map_err(|_| error!(CrashError::Arithmetic))
}

fn referral_v4_locked_max(gross: u128, cap: u64) -> u64 {
    gross.min(cap as u128) as u64
}

// Compute min(floor(value * bps / BPS), cap) without multiplying an
// unbounded lifetime u128 counter before the cap check.
fn capped_referral_v4_bps(value: u128, bps: u16, cap: u64) -> Result<u64> {
    if bps == 0 || cap == 0 { return Ok(0); }
    let threshold = ((cap as u128) * BPS as u128 + bps as u128 - 1) / bps as u128;
    if value >= threshold { return Ok(cap); }
    u64::try_from(value * bps as u128 / BPS as u128)
        .map_err(|_| error!(CrashError::Arithmetic))
}

fn checked_referral_v4_pending_stake(settled: u128, pending: u128, stake: u64) -> Result<u128> {
    let new_pending = pending.checked_add(stake as u128)
        .ok_or(error!(CrashError::Arithmetic))?;
    require!(settled.checked_add(new_pending)
        .ok_or(error!(CrashError::Arithmetic))? <= u64::MAX as u128,
        CrashError::ReferralV4VolumeLimit);
    Ok(new_pending)
}

fn referral_v4_owner_award(pool: u64, owner_volume: u128, epoch_volume: u128,
    owner_earned_fees: u128, fee_allocation_bps: u16, cap: u64,
    minimum: u64) -> Result<u64> {
    require!(owner_volume <= epoch_volume && epoch_volume <= u64::MAX as u128 &&
        minimum > 0 && minimum <= cap, CrashError::InvalidReferralAward);
    if epoch_volume == 0 { return Ok(0); }
    let numerator = (pool as u128).checked_mul(owner_volume)
        .ok_or(error!(CrashError::Arithmetic))?;
    let raw = u64::try_from(numerator / epoch_volume)
        .map_err(|_| error!(CrashError::Arithmetic))?;
    let owner_fee_cap = capped_referral_v4_bps(owner_earned_fees,
        fee_allocation_bps, cap)?;
    let capped = raw.min(cap).min(owner_fee_cap);
    Ok(if capped < minimum { 0 } else { capped })
}

fn require_referral_v4_solvent(escrow: &Account<ReferralEscrowV4>) -> Result<()> {
    let obligations = checked_add(checked_add(escrow.available, escrow.potential_locked)?,
        checked_add(escrow.epoch_pool_locked, escrow.award_reserved)?)?;
    let accounted = checked_add(obligations,
        checked_add(escrow.total_paid, escrow.total_withdrawn)?)?;
    require!(accounted == escrow.total_funded, CrashError::ReferralEscrowInsolvent);
    let rent = Rent::get()?.minimum_balance(8 + ReferralEscrowV4::INIT_SPACE);
    require!(escrow.to_account_info().lamports() >= checked_add(rent, obligations)?,
        CrashError::ReferralEscrowInsolvent);
    Ok(())
}

fn release_game_bet_reserve(vault: &mut Vault, round: &mut Round,
    stake: u64, max_payout: u64) -> Result<()> {
    vault.unsettled_stakes = checked_sub(vault.unsettled_stakes, stake)?;
    vault.reserved_payout = checked_sub(vault.reserved_payout, max_payout)?;
    round.reserved_payout = checked_sub(round.reserved_payout, max_payout)?;
    round.outstanding_bets = checked_sub(round.outstanding_bets, 1)?;
    Ok(())
}

fn release_v4_bet_reserve(vault: &mut Vault, round: &mut Round, bet: &BetV4) -> Result<()> {
    release_game_bet_reserve(vault, round, bet.stake, bet.max_payout)
}

fn mul_div(a: u64, b: u64, denominator: u64) -> Result<u64> {
    require!(denominator > 0, CrashError::Arithmetic);
    let result = (a as u128)
        .checked_mul(b as u128)
        .ok_or(error!(CrashError::Arithmetic))?
        .checked_div(denominator as u128)
        .ok_or(error!(CrashError::Arithmetic))?;
    u64::try_from(result).map_err(|_| error!(CrashError::Arithmetic))
}

fn vault_nav(vault: &Vault, info: &AccountInfo) -> Result<u64> {
    let rent = Rent::get()?.minimum_balance(8 + Vault::INIT_SPACE);
    let mut nav = checked_sub(info.lamports(), rent)?;
    nav = checked_sub(nav, vault.unsettled_stakes)?;
    nav = checked_sub(nav, vault.accrued_fees)?;
    checked_sub(nav, vault.operator_bond)
}

fn require_risk_capacity(nav: u64, unsettled: u64, reserved: u64) -> Result<()> {
    let net_exposure = checked_sub(reserved, unsettled)?;
    let limit = mul_div(nav, MAX_UTILIZATION_BPS, BPS)?;
    require!(net_exposure <= limit, CrashError::RiskLimit);
    Ok(())
}

fn transfer_from_vault(vault: &AccountInfo, recipient: &AccountInfo, amount: u64) -> Result<()> {
    let vault_after = checked_sub(vault.lamports(), amount)?;
    let recipient_after = checked_add(recipient.lamports(), amount)?;
    **vault.try_borrow_mut_lamports()? = vault_after;
    **recipient.try_borrow_mut_lamports()? = recipient_after;
    Ok(())
}

fn release_bet_reserve(vault: &mut Vault, round: &mut Round, bet: &Bet) -> Result<()> {
    vault.unsettled_stakes = checked_sub(vault.unsettled_stakes, bet.stake)?;
    vault.reserved_payout = checked_sub(vault.reserved_payout, bet.max_payout)?;
    round.reserved_payout = checked_sub(round.reserved_payout, bet.max_payout)?;
    round.outstanding_bets = checked_sub(round.outstanding_bets, 1)?;
    Ok(())
}

fn initialize_play(play: &mut PlayAccount, owner: Pubkey, bump: u8) -> Result<()> {
    if play.owner == Pubkey::default() {
        play.owner = owner;
        play.balance = 0;
        play.total_funded = 0;
        play.deposit_count = 0;
        play.first_deposit_slot = 0;
        play.first_deposit_amount = 0;
        play.bump = bump;
    }
    require_keys_eq!(play.owner, owner, CrashError::InvalidPlayAccount);
    Ok(())
}

fn record_play_funding(play: &mut PlayAccount, amount: u64) -> Result<()> {
    let slot = Clock::get()?.slot;
    if play.deposit_count == 0 {
        play.first_deposit_slot = slot;
        play.first_deposit_amount = amount;
    }
    play.total_funded = checked_add(play.total_funded, amount)?;
    play.deposit_count = checked_add(play.deposit_count, 1)?;
    play.balance = checked_add(play.balance, amount)?;
    Ok(())
}

fn configure_play_session(
    session: &mut PlaySession,
    owner: Pubkey,
    bump: u8,
    delegate: Pubkey,
    expires_at_slot: u64,
    max_stake: u64,
    max_cumulative_stake: u64,
) -> Result<()> {
    let slot = Clock::get()?.slot;
    require!(delegate != Pubkey::default() && delegate != owner, CrashError::InvalidPlaySession);
    require!(expires_at_slot > slot && expires_at_slot <= checked_add(slot, MAX_PLAY_SESSION_SLOTS)?,
        CrashError::InvalidPlaySessionLimits);
    require!((MIN_STAKE..=MAX_STAKE).contains(&max_stake), CrashError::InvalidPlaySessionLimits);
    require!(max_cumulative_stake >= max_stake && max_cumulative_stake <= MAX_PLAY_SESSION_WAGER,
        CrashError::InvalidPlaySessionLimits);
    if session.owner == Pubkey::default() {
        session.owner = owner;
        session.bump = bump;
    }
    require_keys_eq!(session.owner, owner, CrashError::InvalidPlaySession);
    session.delegate = delegate;
    session.expires_at_slot = expires_at_slot;
    session.max_stake = max_stake;
    session.max_cumulative_stake = max_cumulative_stake;
    session.used_stake = 0;
    session.active = true;
    Ok(())
}

fn release_play_bet_reserve(vault: &mut Vault, round: &mut Round, bet: &PlayBet) -> Result<()> {
    vault.unsettled_stakes = checked_sub(vault.unsettled_stakes, bet.stake)?;
    vault.reserved_payout = checked_sub(vault.reserved_payout, bet.max_payout)?;
    round.reserved_payout = checked_sub(round.reserved_payout, bet.max_payout)?;
    round.outstanding_bets = checked_sub(round.outstanding_bets, 1)?;
    Ok(())
}

fn multiplier_at_slot(elapsed: u64) -> Result<u32> {
    let e = elapsed as u128;
    let raw = 10_000u128
        .checked_add(100u128.checked_mul(e).ok_or(error!(CrashError::Arithmetic))?)
        .and_then(|n| n.checked_add(3u128.checked_mul(e)?.checked_mul(e)?))
        .ok_or(error!(CrashError::Arithmetic))?;
    Ok(raw.min(MAX_CRASH_BPS as u128) as u32)
}

fn crash_point(seed: &[u8; 32], entropy_hash: &[u8; 32], round_id: u64) -> u32 {
    let digest = hashv(&[b"CRASH_V1".as_ref(), seed.as_ref(), entropy_hash.as_ref(), &round_id.to_le_bytes()]).to_bytes();
    let x = ((digest[0] as u64) << 44)
        | ((digest[1] as u64) << 36)
        | ((digest[2] as u64) << 28)
        | ((digest[3] as u64) << 20)
        | ((digest[4] as u64) << 12)
        | ((digest[5] as u64) << 4)
        | ((digest[6] as u64) >> 4);
    let scale = 1u128 << 52;
    let value = (HOUSE_RETURN_BPS as u128) * scale / (scale - x as u128);
    value.clamp(BPS as u128, MAX_CRASH_BPS as u128) as u32
}

fn read_slot_hash(account: &AccountInfo, target_slot: u64) -> Result<[u8; 32]> {
    require_keys_eq!(*account.key, slot_hashes::ID, CrashError::MalformedSlotHashes);
    let data = account.try_borrow_data()?;
    require!(data.len() >= 8, CrashError::MalformedSlotHashes);
    let count = u64::from_le_bytes(data[0..8].try_into().map_err(|_| error!(CrashError::MalformedSlotHashes))?);
    require!(count <= 512, CrashError::MalformedSlotHashes);
    let required = 8usize.checked_add((count as usize).checked_mul(40).ok_or(error!(CrashError::MalformedSlotHashes))?).ok_or(error!(CrashError::MalformedSlotHashes))?;
    require!(data.len() >= required, CrashError::MalformedSlotHashes);
    for index in 0..(count as usize) {
        let offset = 8 + index * 40;
        let slot = u64::from_le_bytes(data[offset..offset + 8].try_into().map_err(|_| error!(CrashError::MalformedSlotHashes))?);
        if slot == target_slot {
            return data[offset + 8..offset + 40].try_into().map_err(|_| error!(CrashError::MalformedSlotHashes));
        }
    }
    err!(CrashError::SlotHashMissing)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_fairness_vector() {
        let seed = [7u8; 32];
        let entropy_hash = [11u8; 32];
        assert_eq!(
            hashv(&[&seed]).to_bytes(),
            [0x4b,0xb0,0x6f,0x8e,0x4e,0x3a,0x77,0x15,0xd2,0x01,0xd5,0x73,0xd0,0xaa,0x42,0x37,0x62,0xe5,0x5d,0xab,0xd6,0x1a,0x2c,0x02,0x27,0x8f,0xa5,0x6c,0xc6,0xd2,0x94,0xe0]
        );
        assert_eq!(crash_point(&seed, &entropy_hash, 42), 24_648);
    }

    #[test]
    fn payout_curve_and_risk_capacity() {
        assert_eq!(multiplier_at_slot(1).unwrap(), 10_103);
        assert_eq!(multiplier_at_slot(100).unwrap(), 50_000);
        assert!(require_risk_capacity(1_000, 100, 1_000).is_ok());
        assert!(require_risk_capacity(1_000, 100, 1_001).is_err());
    }

    #[test]
    fn referral_v4_liability_math_caps_large_cohorts_without_overflow() {
        assert_eq!(referral_v4_wager_reserve(10_000_000, 100).unwrap(), 100_000);
        assert_eq!(referral_v4_wager_reserve(10_000_001, 100).unwrap(), 100_001);
        assert_eq!(referral_v4_locked_max(u128::MAX, 5_000_000), 5_000_000);
        assert_eq!(capped_referral_v4_bps(u128::MAX, 10_000, 5_000_000).unwrap(), 5_000_000);
        assert_eq!(capped_referral_v4_bps(u128::MAX, 1, 5_000_000).unwrap(), 5_000_000);
        assert_eq!(capped_referral_v4_bps(10_000_000, 100, 5_000_000).unwrap(), 100_000);
        assert_eq!(capped_referral_v4_bps(25_000, 10_000, 5_000_000).unwrap(), 25_000);
        assert_eq!(checked_referral_v4_pending_stake(u64::MAX as u128 - 3, 2, 1).unwrap(), 3);
        assert!(checked_referral_v4_pending_stake(u64::MAX as u128 - 3, 2, 2).is_err());
        assert!(checked_referral_v4_pending_stake(0, u128::MAX, 1).is_err());
    }

    #[test]
    fn referral_v4_owner_awards_are_bounded_by_the_published_pool() {
        assert_eq!(referral_v4_owner_award(75_000, 20_000_000,
            30_000_001, 50_000, 10_000, 40_000, 30_000).unwrap(), 40_000);
        assert_eq!(referral_v4_owner_award(75_000, 10_000_001,
            30_000_001, 25_000, 10_000, 40_000, 30_000).unwrap(), 0);
        assert_eq!(referral_v4_owner_award(75_000, 10_000_000,
            30_000_000, 0, 10_000, 40_000, 1).unwrap(), 0,
            "winning-only volume earns no award without owner-generated fees");
        assert_eq!(referral_v4_owner_award(75_000, 10_000_000,
            30_000_000, 10_000, 5_000, 40_000, 1).unwrap(), 5_000,
            "mixed win/loss volume is limited to this owner's fee share");
        assert_eq!(referral_v4_owner_award(0, 0, 0, 0, 10_000, 40_000, 30_000).unwrap(), 0);
        assert!(referral_v4_owner_award(100, 11, 10, 10, 10_000, 100, 1).is_err());
        for pool in [0, 1, 100, 75_000, u64::MAX] {
            for owner_parts in [[1u128, 2, 3], [3, 3, 4], [1, 1, 999_999]] {
                let total = owner_parts.iter().sum::<u128>();
                let mut paid = 0u128;
                for volume in owner_parts {
                    paid += referral_v4_owner_award(pool, volume, total,
                        volume, 10_000, pool.max(1), 1).unwrap() as u128;
                }
                assert!(paid <= pool as u128);
            }
        }
    }
}
