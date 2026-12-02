# Epitope recall: definition and reimplementation notes

Verified against `skills/protein-design-agent-orchestrator/scripts/self_consistency.py`
in the `agentic-protein-design-pipeline` repository, commit `3749acc`.

> NOTE: This is distance-based only - it tends to fail for small, thin targets.
> A better approach based on dSASA has been developed in the `skills/protein-design-agent-orchestrator/ 
> - the new approach should be used instead.

## What it measures

Given an intended epitope (a set of target residue numbers), epitope recall is **the
fraction of those residues that the binder actually touches**. It is a coverage measure of
the interface against the epitope we aimed at, not a quality measure of the interface.

The 5 Å heavy-atom test is the same contact rule DockQ uses for `fnat`. The set being
recalled is different, and pDockQ / pDockQ2 are a different kind of score. See
[Relation to DockQ, DockQ2, and pDockQ2](#relation-to-dockq-dockq2-and-pdockq2).

## Inputs

Two structures of the same complex, each containing the target chain(s) and the binder
chain:

- **design** — the structure the designer proposed. For `rfd3` this is the ProteinMPNN
  output, `rfd3/mpnn/output/*.cif`.
- **prediction** — an independent refold of the design's sequence. For `rfd3` this is the
  RosettaFold3 output. An MPNN output is a design, not a refold: using one here removes the
  independent evidence.

Plus the epitope as a list of residue numbers, and the chain they belong to.

## Setup common to all three measures

1. **Parse heavy atoms only**, first altloc per atom name, dropping any atom with a
   non-finite coordinate (RFdiffusion3's MPNN step writes a terminal OXT with NaN
   coordinates; NaN fails a `<=` comparison silently rather than raising, so a residue
   owning one reports no contact). Count what you dropped.

2. **Pair target residues between the two files by sequence alignment**, then index both
   structures by the paired index `i`. This is load-bearing: one epitope argument can then
   read both files, because index `i` is the same physical residue in each whatever number
   each file gives it. The design and the prediction frequently number the target
   differently (`rfd3`'s MPNN output restarts the target at 1; the prediction keeps author
   numbering).

3. **Resolve the epitope in the design's numbering.** Build
   `idx_of: residue_number -> paired index` from the design's target labels for the chosen
   chain. Apply an integer `epitope_offset` if the epitope is supplied in the target card's
   numbering and the design renumbered.

4. **Refuse on an unresolved epitope.** If any requested residue number is absent from that
   chain, raise, naming the missing numbers and the chain's numbered span. Do not compute
   over the subset by default. This is the single most important behaviour to reproduce: a
   recall over whichever residues happened to exist reads exactly like a recall over the
   epitope. In one campaign an epitope was given in the card's numbering, 3 of its 17
   numbers coincidentally existed in the renumbered chain as unrelated residues, and a
   reported `0.00` was really `0.50`. An explicit opt-in flag may allow the partial
   computation, with a warning.

5. **Per-residue minimum distances.** For each target residue, compute the minimum distance
   from any of its atoms to any binder atom. Do this within each structure separately, with
   no superposition — the design and the prediction are each measured in their own frame.

## The three measures

All three have the same denominator: the number of epitope residues resolved in the
design. Numerators differ only in which structure and which contact test.

| Column | Structure measured | Contact test | Threshold |
|---|---|---|---|
| `epitope_recall_design` | design | heavy atom to heavy atom | 5.0 A |
| `epitope_recall_prediction` | prediction | heavy atom to heavy atom | 5.0 A |
| `epitope_recall_design_cb` | design | CB to CB | 9.0 A |

```
recall = |{ e in epitope_resolved : min_dist(e, binder) <= cutoff }| / |epitope_resolved|
```

**`epitope_recall_design`** says what the design proposes. **`epitope_recall_prediction`**
says where an independent predictor puts the binder. They answer different questions and a
campaign needs both: with only the second you cannot separate a design that never aimed at
the epitope from one that aimed and was not reproduced.

**`epitope_recall_design_cb`** exists because the design file often has no side chains.
`rfd3` publishes N, CA, C, O only — 4.0 heavy atoms per residue measured, against 8.20 for
the full-atom target chain in the same file. A 5 A heavy-atom test between a backbone-only
binder and a full-atom target is not conservative, it is measuring something else, and it
looks well-formed because the target side is complete (median contacts 18.5 design against
53.5 refold on one arm). So:

- Measure `binder_atoms_per_residue_design`, the mean heavy atoms per residue on the
  design's binder chain, and **carry it as a column**.
- Below **4.5**, treat the binder as backbone-only: leave `epitope_recall_design`,
  `n_contacts_design`, `fnat`, `fnonnat` and `sc_dockq` **empty, not zero**, and report
  `epitope_recall_design_cb` instead. Record which test was used in a
  `design_contact_basis` column.
- The pose columns (`sc_rmsd`, `sc_tm`) are unaffected: they are C-alpha based.

## The CB proxy

Place CB from the backbone by ideal tetrahedral geometry, the construction AlphaFold and
RFdiffusion use for their own contact definitions. Glycine takes a virtual CB the same way,
so the measure does not depend on sequence:

```python
b, c = CA - N, C - CA
a = cross(b, c)
CB = -0.58273431*a + 0.56802827*b - 0.54067466*c + CA
```

Use the real CB when the file has one. Score **CB to CB on both chains** — a
CB-to-any-heavy-atom test would reintroduce the asymmetry that caused the original bug.

**9.0 A is calibrated, not conventional.** Scored against the full-atom heavy-atom call on
100 refolds, 600 residue-design pairs with 333 true contacts: the usual 8.0 A cutoff agreed
80 per cent of the time but missed 95 real contacts against 25 spurious ones; 9.0 A balanced
them at 57 against 52 and recovered the aggregate count to 338 against 333. Per residue the
proxy agrees only 82 per cent of the time, so **an arm-level rate computed this way is
trustworthy and an individual design's recall is not**. Recalibrate per campaign: the
balanced point moves with interface geometry.

## Companion columns worth carrying

- `epitope_contacted_design`, `epitope_missed_design` — the residue lists, reported back in
  the numbering the caller supplied (subtract the offset), so they read against the target
  card without undoing it.
- `off_epitope_frac_design` — of all target residues the binder contacts, the fraction
  outside the epitope. `1 - |contacted ∩ epitope| / |contacted|`, using the same contact set
  as the recall.
- `epitope_n` — the number requested, so a reader can see the denominator.

## Relation to DockQ, DockQ2, and pDockQ2

Four scores get conflated because three of them share a name with DockQ and all of them
count interface contacts. Only DockQ `fnat` is the same kind of quantity as epitope recall.

| Score | Question it answers | Reference it needs | Contact rule | What enters the fraction |
|---|---|---|---|---|
| DockQ `fnat` ([Basu & Wallner 2016](https://doi.org/10.1371/journal.pone.0161879); unchanged in [DockQ v2](https://doi.org/10.1093/bioinformatics/btae586)) | Were the reference interface pairs recovered? | A native complex | Minimum atom–atom distance < 5 Å (4 Å with `--capri_peptide`) | Residue **pairs**. `fnat = nat_correct / nat_total`, denominator from the reference |
| Epitope recall | Did the binder touch the residues we named? | An epitope residue list | Minimum heavy-atom distance ≤ 5 Å, or CB–CB ≤ 9 Å | Target **residues**. The binder partner does not matter |
| pDockQ ([Bryant, Pozzati & Elofsson 2022](https://doi.org/10.1038/s41467-022-28865-w)) | How confident is this dimer interface, on a DockQ-like scale? | None | CB–CB ≤ 8 Å (CA for glycine) | `mean interface pLDDT × log10(n_contacts)`, then a sigmoid |
| pDockQ2 ([Zhu et al. 2023](https://doi.org/10.1093/bioinformatics/btad424)) | How confident is this chain's interface in a multimer? | None | Port-dependent; see below | `interface pLDDT × mean 1/(1+(PAE/10)²)`, then a sigmoid |

DockQ v2 ([Mirabello & Wallner 2024](https://academic.oup.com/bioinformatics/article/40/10/btae586/7796530),
[bjornwallner/DockQ](https://github.com/bjornwallner/DockQ)) kept the contact test and the formula

```
DockQ = (fnat + 1/(1+(iRMSD/1.5)^2) + 1/(1+(LRMSD/8.5)^2)) / 3
```

and added multimer chain mapping, nucleic acids, small molecules, plus `fnonnat`, `F1`,
and a clash count. One sentence in that paper divides the number of correct contacts by
the number of contacts **in the model**. That is precision. The code does not: `calc_DockQ`
sets `fnat = nat_correct / nat_total` with `nat_total` counted on the reference, and the
README calls `fnat` recall. `fnonnat = nonnat_count / model_total` is the model-side
fraction. Follow the code.

### Same 5 Å test, different set

`epitope_recall_*` and DockQ `fnat` both mark a contact from a minimum inter-residue
distance, each structure in its own frame. DockQ superposes only afterwards, for iRMSD
and LRMSD. Both also align sequences before indexing, so one residue index is the same
physical residue in both files. DockQ v2 takes every atom the parser kept (the CAPRI
definition, and the program banner, say heavy atoms). Epitope recall drops hydrogens and
non-finite coordinates before the distance.

The sets differ:

- `fnat` recalls specific pairs — target residue *i* with binder residue *j*, as they
  occur in the reference.
- Epitope recall recalls target residues — *i* is a hit when any binder atom is inside
  the cutoff.

A pose that covers every named epitope residue with the wrong binder residues scores
recall 1 and a low `fnat`. A pose that recovers every native pair while leaving part of a
larger epitope untouched scores `fnat` 1 and a low recall: residues with no reference
contact never enter `nat_total`. `off_epitope_frac` is the residue-level companion of
`fnonnat`. Both measure contacts outside the reference set. `fnonnat` still counts a
wrong partner sitting on the right epitope residue as non-native; `off_epitope_frac`
counts that residue as on-epitope.

The other DockQ cutoffs are easy to mix up with the CB proxy. iRMSD uses a 10 Å
heavy-atom neighbourhood only to choose which backbone atoms to superpose. Peptide mode
tightens `fnat` to 4 Å and defines that iRMSD neighbourhood at 8 Å on CB (CA where CB is
absent). The 9 Å CB–CB proxy here stands in for the 5 Å heavy-atom call when the design
binder is backbone-only, glycine included via a virtual CB. It is a substitute for the
`fnat` contact test. The `fnat`, `fnonnat`, and `sc_dockq` columns are left empty in that
case for the same reason `epitope_recall_design` is: the heavy-atom contact they share
is not defined on a backbone-only binder.

### pDockQ and pDockQ2 do not see the epitope

Both are sigmoids fitted so the output sits on the DockQ scale when no reference complex
exists. The distance cutoff only selects which residues contribute pLDDT, and for pDockQ2
which PAE pairs. Residue identity is then discarded. A confident interface on the wrong
patch scores high pDockQ2 and low epitope recall. That is the same split the campaign
already uses: epitope recall asks where the binder sits, and interface PAE (or these
predicted-DockQ scores) asks whether that interface is believed.

Published forms, and the two ports linked from this comparison:

- **pDockQ.** The [FoldDock script](https://gitlab.com/ElofssonLab/FoldDock/-/blob/main/src/pdockq.py)
  and [`af_analysis.compute_pdockQ`](https://github.com/samuelmurail/af_analysis/blob/main/src/af_analysis/analysis.py)
  use CB–CB ≤ 8 Å, the mean pLDDT of the unique interface residues on both chains, and
  `x = that mean × log10(n_pairs)`. Sigmoid
  `0.724 / (1 + exp(−0.052 (x − 152.611))) + 0.018`.
- **pDockQ2.** Zhu et al. score each chain against every other chain (`DockQi`):
  `x = ⟨pLDDT⟩_interface × ⟨1 / (1 + (PAE/10)²)⟩`, sigmoid
  `1.31034849 / (1 + exp(−0.0747157696 (x − 84.7326239))) + 0.00501886443`.
  The two ports share that sigmoid and differ in the contact rule:
  - [proto-tools `run_pdockq2`](https://github.com/evo-design/proto-tools/blob/ec77fd1714f2a91bcb02be54b43ec53d4cb36c4a/proto_tools/tools/structure_scoring/pdockq2/pdockq2.py)
    uses CA–CA at a default of 10 Å. Its own notes say 8 Å is the Elofsson cutoff the
    sigmoid was calibrated against, and 10 Å is the germinal wrapper default. pLDDT is
    contact-weighted (a residue counts once per cross-chain contact) and multiplied by
    100, so the sigmoid sees the 0–100 scale it was fit on. The headline `pdockq2` is
    the mean per-chain score over target chains that contact the binder.
  - [`af_analysis.compute_pdockQ2`](https://github.com/samuelmurail/af_analysis/blob/main/src/af_analysis/analysis.py)
    defaults to 8 Å on `TOKEN_SEL` (CA for protein, P for nucleic acid). pLDDT is the
    mean over contact-pair instances of the chain being scored, on the B-factor scale
    as stored (no ×100). It returns one score per chain against all other chains
    (`pdockq2_{chain}`), with no binder/target split.

A residue inside a pDockQ2 interface is therefore not an epitope-recall contact. Both
ports use a CA cutoff (8 Å or 10 Å), and the set is whichever residues this model placed
against this chain. There is no epitope list in the denominator.

## Expected behaviour

The epitope gate rejects almost nothing. Designs land on the chosen surface reliably and
form a confident, reproducible interface rarely, so the interface PAE and pose RMSD gates
do the filtering. An epitope gate that passes everything is the normal case here, not a
sign the gate is broken.
