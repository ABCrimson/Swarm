//! The commits of a push that another branch of `origin` has already.
//!
//! After a merge of `origin/develop` a push takes along whatever that branch has and
//! the thread's own on `origin` lacks. Nobody reads a hundred of them by name, so
//! they are told by branch and number, and their number holds nothing.
//!
//! That a branch of `origin` has them is this clone's word: a ref can be out of
//! date, and whoever works in the clone can write one. So what they hold is looked
//! through all the same, for names that the deny list keeps out of a commit. The
//! look has an end, [`MAX_COMMITS`] and [`SCAN_TIMEOUT`], and says when it came
//! before the last commit. Only the refs of the thread's own branch and of its base
//! are believed.

use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::time::Instant;

use serde::Serialize;

use super::seal::{self, MAX_UNPUSHED};
use super::{SkippedFile, reads};
use crate::error::AppError;
use crate::git::cli::{self, Bounds, Env, SCAN_TIMEOUT};
use crate::git::sealed::no_fetch;

/// As many commits as are looked through.
const MAX_COMMITS: usize = 10_000;

/// As many bytes as git may answer to one question: the parents of about 150,000
/// commits, or the names of as many files.
const MAX_ANSWER: usize = 16 * 1024 * 1024;

/// See the module doc.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Elsewhere {
    /// The branches, those with the most commits first and then those that hold
    /// the fewest others: at most 50. The base branch counts what the
    /// thread took over from it since it began, and the others what the base
    /// branch lacks, which two of them can both have.
    pub branches: Vec<BranchHas>,
    /// How many more branches there are.
    pub more_branches: u32,
    /// The commits that the base branch lacks, each counted once.
    pub waiting: u32,
    /// The newest commits with a file that the deny list would have kept out, at
    /// most 50.
    pub withheld: Vec<WithheldElsewhere>,
    /// Whether every commit was looked through. If not, the numbers count those that
    /// were found until then.
    pub all_read: bool,
}

/// A branch of `origin`, and how many commits of the push it has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BranchHas {
    /// With its remote: `origin/develop`.
    pub branch: String,
    /// How many.
    pub commits: u32,
}

/// A commit that another branch has, and what should not be in it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WithheldElsewhere {
    /// The commit.
    pub sha: String,
    /// The first line of its message, redacted.
    pub subject: String,
    /// The first of [`Elsewhere::branches`] that has it, if one of them does.
    pub branch: Option<String>,
    /// Files it holds that the deny list would have kept out.
    pub files: Vec<SkippedFile>,
}

impl Elsewhere {
    /// Nothing is elsewhere, or nobody knows: then the list has it all.
    pub(super) const fn nothing() -> Self {
        Self {
            branches: Vec::new(),
            more_branches: 0,
            waiting: 0,
            withheld: Vec::new(),
            all_read: true,
        }
    }
}

/// Questions with one end for all of them.
struct Look<'a> {
    worktree: &'a Path,
    until: Instant,
    /// Whether git answered each of them to its end.
    whole: bool,
}

impl Look<'_> {
    /// What git answers, as far as it came.
    fn ask(&mut self, args: &[&str], stdin: Option<&[u8]>) -> Result<Vec<u8>, AppError> {
        let timeout = self.until.saturating_duration_since(Instant::now());
        if timeout.is_zero() {
            self.whole = false;
            return Ok(Vec::new());
        }
        let bounds = Bounds {
            env: Env::Also(&no_fetch()),
            stdin,
            max_stdout: MAX_ANSWER,
            timeout,
        };
        match cli::run_bounded(&reads(self.worktree, args), &bounds) {
            Ok(ran) => {
                self.whole &= !ran.cut && ran.output.success();
                Ok(ran.output.stdout)
            }
            Err(AppError::GitTimeout { .. }) => {
                self.whole = false;
                Ok(Vec::new())
            }
            Err(error) => Err(error),
        }
    }

    /// The ids of the newest commits of `range`.
    fn commits(&mut self, range: &[&str]) -> Result<Vec<String>, AppError> {
        let max = format!("--max-count={}", MAX_COMMITS + 1);
        let args = [&["rev-list", "--ignore-missing", &max], range, &["--"]].concat();
        let mut commits = lines(&self.ask(&args, None)?);
        if commits.len() > MAX_COMMITS {
            self.whole = false;
            commits.truncate(MAX_COMMITS);
        }
        Ok(commits)
    }
}

fn lines(answer: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(answer);
    text.lines().map(str::to_owned).collect()
}

/// Commits, and the parents of each.
type Graph = HashMap<String, Vec<String>>;

/// Everything of `graph` that `tip` reaches.
fn reached<'a>(graph: &'a Graph, tip: &str) -> HashSet<&'a str> {
    let mut seen = HashSet::new();
    let mut next: Vec<&str> = graph
        .get_key_value(tip)
        .map(|(tip, _)| tip.as_str())
        .into_iter()
        .collect();
    while let Some(commit) = next.pop() {
        if seen.insert(commit) {
            let parents = graph.get(commit).into_iter().flatten();
            next.extend(parents.filter_map(|parent| {
                let (parent, _) = graph.get_key_value(parent)?;
                Some(parent.as_str())
            }));
        }
    }
    seen
}

/// A branch that has commits of the push.
struct Found {
    branch: String,
    tip: String,
    commits: usize,
    /// How many it has that neither the thread's branch nor the base has.
    holds: usize,
}

fn number(count: usize) -> u32 {
    u32::try_from(count).unwrap_or(u32::MAX)
}

/// The commits of `head` that the branch of the thread on `origin` lacks and
/// another ref of `origin` has. `branches` are the thread's own one and its base,
/// and `base_commit` is where the thread began: what the base branch had by then
/// is not told.
///
/// # Errors
///
/// [`AppError::Git`] when git could not be started. What git cannot answer is
/// `all_read: false`.
pub(super) fn elsewhere(
    worktree: &Path,
    head: &str,
    base_commit: &str,
    branches: [&str; 2],
) -> Result<Elsewhere, AppError> {
    let mut look = Look {
        worktree,
        until: Instant::now() + SCAN_TIMEOUT,
        whole: true,
    };
    let [own, base] = branches.map(|branch| format!("refs/remotes/origin/{branch}"));

    // What neither of the two has, and of that what another one has.
    let lacking = look.commits(&[head, "--not", &own, &base])?;
    let on_no_ref = look.commits(&[head, "--not", "--remotes=origin"])?;
    let mut graph = Graph::new();
    let mut tips = Vec::new();
    if lacking.len() > on_no_ref.len() || !look.whole {
        let others = [
            "rev-list",
            "--ignore-missing",
            "--parents",
            "--remotes=origin",
            "--not",
            &own,
            &base,
            "--",
        ];
        graph = lines(&look.ask(&others, None)?)
            .iter()
            .filter_map(|line| {
                let mut ids = line.split(' ').map(str::to_owned);
                Some((ids.next()?, ids.collect()))
            })
            .collect();
        tips = refs_of_origin(&mut look)?;
    }
    let others: HashSet<&str> = lacking
        .iter()
        .map(String::as_str)
        .filter(|&commit| graph.contains_key(commit))
        .collect();

    // What the thread took over from its base since it began.
    let mut of_base = Vec::new();
    if look.whole {
        let since = look.commits(&[head, "--not", &own, base_commit])?;
        let lacking: HashSet<&String> = lacking.iter().collect();
        of_base = since;
        of_base.retain(|commit| !lacking.contains(commit));
    }

    let mut found: Vec<Found> = tips
        .into_iter()
        // Thousands of branches with thousands of commits each take their time.
        .take_while(|_| {
            let is_time = Instant::now() < look.until;
            look.whole &= is_time;
            is_time
        })
        .map(|(branch, tip)| {
            let all = reached(&graph, &tip);
            Found {
                commits: all.iter().filter(|&commit| others.contains(commit)).count(),
                holds: all.len(),
                branch,
                tip,
            }
        })
        .filter(|found| found.commits > 0)
        .collect();
    found.sort_by(|one, other| {
        let most_first = other.commits.cmp(&one.commits);
        most_first.then_with(|| (one.holds, &one.branch).cmp(&(other.holds, &other.branch)))
    });
    let more_branches = number(found.len().saturating_sub(MAX_UNPUSHED));
    found.truncate(MAX_UNPUSHED);

    let ordered: Vec<&str> = lacking
        .iter()
        .map(String::as_str)
        .filter(|commit| others.contains(commit))
        .chain(of_base.iter().map(String::as_str))
        .take(MAX_COMMITS)
        .collect();
    look.whole &= ordered.len() == others.len() + of_base.len();
    let mut withheld = look_through(&mut look, &ordered)?;
    let base = crate::redact::sanitize(&format!("origin/{}", branches[1]));
    if !withheld.is_empty() {
        let of_base: HashSet<&str> = of_base.iter().map(String::as_str).collect();
        let by_branch: Vec<(&str, HashSet<&str>)> = found
            .iter()
            .map(|found| (found.branch.as_str(), reached(&graph, &found.tip)))
            .collect();
        for commit in &mut withheld {
            let sha = commit.sha.as_str();
            commit.branch = if of_base.contains(sha) {
                Some(base.clone())
            } else {
                let mut has = by_branch.iter().filter(|(_, all)| all.contains(sha));
                has.next().map(|&(branch, _)| branch.to_owned())
            };
        }
    }

    let of_base = (!of_base.is_empty()).then(|| BranchHas {
        branch: base,
        commits: number(of_base.len()),
    });
    let of_others = found.into_iter().map(|found| BranchHas {
        branch: found.branch,
        commits: number(found.commits),
    });
    Ok(Elsewhere {
        branches: of_base.into_iter().chain(of_others).collect(),
        more_branches,
        waiting: number(others.len()),
        withheld,
        all_read: look.whole,
    })
}

/// The refs of `origin`, by their names on a page, and the commit of each. A name
/// for another one of them (`origin/HEAD`) is left out.
fn refs_of_origin(look: &mut Look<'_>) -> Result<Vec<(String, String)>, AppError> {
    let format = "--format=%(refname)%00%(symref)%00%(objectname)%00%(*objectname)";
    let answer = lines(&look.ask(&["for-each-ref", format, "refs/remotes/origin/"], None)?);
    let refs: Vec<[&str; 4]> = answer
        .iter()
        .filter_map(|line| line.split('\0').collect::<Vec<_>>().try_into().ok())
        .collect();
    let names: HashSet<&str> = refs.iter().map(|[name, ..]| *name).collect();
    let told = refs
        .iter()
        .filter(|[_, stands_for, ..]| !names.contains(stands_for));
    Ok(told
        .map(|[name, _, object, peeled]| {
            let name = name.trim_prefix("refs/remotes/");
            let commit = if peeled.is_empty() { object } else { peeled };
            (crate::redact::sanitize(name), (*commit).to_owned())
        })
        .collect())
}

/// The newest of `commits` that hold a file which the deny list would have kept out,
/// not yet with a branch.
fn look_through(look: &mut Look<'_>, commits: &[&str]) -> Result<Vec<WithheldElsewhere>, AppError> {
    if commits.is_empty() {
        return Ok(Vec::new());
    }
    let asked: Vec<&str> = commits.iter().flat_map(|&sha| [sha, "\n"]).collect();
    let answer = look.ask(&seal::FILES_OF_COMMITS, Some(asked.concat().as_bytes()))?;
    let files = seal::files_by_commit(&answer);
    // It stops at the first commit whose trees are not here.
    look.whole &= commits.iter().all(|&sha| files.contains_key(sha));
    let found: Vec<(&str, Vec<SkippedFile>)> = commits
        .iter()
        .filter_map(|&sha| {
            let withheld = seal::withheld_of(files.get(sha)?);
            (!withheld.is_empty()).then_some((sha, withheld))
        })
        .take(MAX_UNPUSHED)
        .collect();
    if found.is_empty() {
        return Ok(Vec::new());
    }
    let shas = found.iter().map(|&(sha, _)| sha);
    let format = "--format=%H%x00%s";
    let args = [
        "log",
        "--no-walk=unsorted",
        "--no-show-signature",
        "--encoding=UTF-8",
        format,
    ];
    let args: Vec<&str> = args.into_iter().chain(shas).chain(["--"]).collect();
    let subjects = lines(&look.ask(&args, None)?);
    let subjects: HashMap<&str, &str> = subjects
        .iter()
        .filter_map(|line| line.split_once('\0'))
        .collect();
    Ok(found
        .into_iter()
        .map(|(sha, files)| WithheldElsewhere {
            sha: sha.to_owned(),
            subject: crate::redact::sanitize(subjects.get(sha).copied().unwrap_or_default()),
            branch: None,
            files,
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::git::test_support::TempRepo;

    /// Both what git could not answer and a commit that its answer leaves out are told.
    #[test]
    fn test_a_look_that_did_not_come_to_its_end_is_not_whole() {
        let repo = TempRepo::new("elsewhere-look");
        let look = || Look {
            worktree: repo.root(),
            until: Instant::now() + SCAN_TIMEOUT,
            whole: true,
        };
        let head = lines(&look().ask(&["rev-parse", "HEAD"], None).unwrap());
        let nowhere = "1".repeat(40);
        let mut whole = look();
        assert_eq!(look_through(&mut whole, &[&head[0]]).unwrap(), []);
        assert!(whole.whole);

        let mut refused = look();
        refused.ask(&["rev-list", &nowhere, "--"], None).unwrap();
        assert!(!refused.whole);

        // Git passes over what is no commit here, and that is no failure of its own.
        let mut passed_over = look();
        let asked = format!("{nowhere}\n");
        let files = &seal::FILES_OF_COMMITS;
        passed_over.ask(files, Some(asked.as_bytes())).unwrap();
        assert!(passed_over.whole, "the control");
        look_through(&mut passed_over, &[&nowhere]).unwrap();
        assert!(!passed_over.whole);
    }
}
