use anchor_lang::solana_program::{
    account_info::AccountInfo,
    entrypoint,
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey::Pubkey,
    system_instruction, system_program,
};

entrypoint!(process_instruction);

/// Localnet-only governance fixture. Modes 0/1 forward a target instruction
/// while signing for a fixed admin/treasury PDA. Mode 2 deliberately omits the
/// admin seeds, mode 3 signs a different PDA, and mode 4 gives the treasury
/// data to prove that a data-bearing PDA cannot fund a System transfer.
fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    let (&mode, payload) = data.split_first().ok_or(ProgramError::InvalidInstructionData)?;
    let (admin, admin_bump) = Pubkey::find_program_address(&[b"admin"], program_id);
    let (treasury, treasury_bump) = Pubkey::find_program_address(&[b"treasury"], program_id);
    let (wrong, wrong_bump) = Pubkey::find_program_address(&[b"wrong"], program_id);
    if mode == 4 {
        let treasury_info = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
        let system_info = accounts.get(1).ok_or(ProgramError::NotEnoughAccountKeys)?;
        if treasury_info.key != &treasury || system_info.key != &system_program::ID ||
            treasury_info.owner != &system_program::ID || !treasury_info.data_is_empty() {
            return Err(ProgramError::InvalidAccountData);
        }
        let bump = [treasury_bump];
        let seeds: &[&[u8]] = &[b"treasury", &bump];
        invoke_signed(&system_instruction::allocate(&treasury, 8),
            &[treasury_info.clone(), system_info.clone()], &[seeds])?;
        invoke_signed(&system_instruction::assign(&treasury, program_id),
            &[treasury_info.clone(), system_info.clone()], &[seeds])?;
        return Ok(());
    }
    let target = accounts.first().ok_or(ProgramError::NotEnoughAccountKeys)?;
    let (signer, seed, bump) = match mode {
        0 | 2 => (admin, b"admin".as_slice(), admin_bump),
        1 => (treasury, b"treasury".as_slice(), treasury_bump),
        3 => (wrong, b"wrong".as_slice(), wrong_bump),
        _ => return Err(ProgramError::InvalidInstructionData),
    };
    let instruction = Instruction {
        program_id: *target.key,
        accounts: accounts[1..].iter().map(|account| AccountMeta {
            pubkey: *account.key,
            is_signer: account.is_signer || account.key == &signer,
            is_writable: account.is_writable,
        }).collect(),
        data: payload.to_vec(),
    };
    if mode == 2 { return invoke(&instruction, accounts); }
    let bump_bytes = [bump];
    let seeds: &[&[u8]] = &[seed, &bump_bytes];
    invoke_signed(&instruction, accounts, &[seeds])
}
