//! The folder an agent works in, and how it lies to the user's home folder.
//!
//! A tier that writes without asking does so below the folder it works in. In
//! the home folder that would be `~/.ssh`, the shell profiles and every
//! project, so there no agent writes without a question: [`WorkFolder::admits`]
//! refuses the Write-Enabled tier, and Codex gets no writable folder
//! ([`WorkFolder::asks_first`], `codex/tier.rs`). The same holds for a
//! folder that contains the home folder (a drive root, `/`, `/home`), and for one
//! that cannot be compared with it. The home folder is the one of
//! [`crate::paths::home_dir`], on Windows the profile folder whatever `HOME` says.
//!
//! Every way to a session goes through this: an
//! [`AgentSpawnSpec`](super::AgentSpawnSpec) takes its folder as a
//! [`WorkFolder`], and there are two ways to get one, a worktree that SWARM made
//! and a folder that was compared.

use std::ffi::OsStr;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};

use super::adapter::TrustTier;
use crate::error::AppError;

/// The folder of one agent session. See the module docs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkFolder {
    path: String,
    reach: Reach,
}

/// How a folder lies to the home folder.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Reach {
    /// The home folder is neither it nor below it.
    Apart,
    IsHome,
    HoldsHome,
    /// Nobody can say, and why. It counts as one that holds the home folder.
    Unknown(String),
}

impl WorkFolder {
    /// A worktree that SWARM made for this worker: a folder of its own, wherever
    /// the repository's root is.
    pub(crate) fn worktree(path: String) -> Self {
        Self {
            path,
            reach: Reach::Apart,
        }
    }

    /// The folder `path`, compared with `home` as both are on disk.
    pub(crate) async fn compared(path: String, home: Result<PathBuf, AppError>) -> Self {
        let folder = PathBuf::from(&path);
        let compared = tokio::task::spawn_blocking(move || {
            let home = home.map_err(|error| error.to_string())?;
            reach(&folder, &home).map_err(|error| error.to_string())
        });
        let reach = match compared.await {
            Ok(reach) => reach.unwrap_or_else(Reach::Unknown),
            Err(error) => Reach::Unknown(error.to_string()),
        };
        Self { path, reach }
    }

    /// The path as it was named.
    pub fn path(&self) -> &str {
        &self.path
    }

    /// Whether `path` leads to this folder, as both are on disk.
    ///
    /// # Errors
    ///
    /// One of them cannot be read.
    pub(crate) async fn is_at(&self, path: String) -> io::Result<bool> {
        let folder = self.path.clone();
        let compared = tokio::task::spawn_blocking(move || {
            let [folder, path] = [folder, path].map(|path| Path::new(&path).canonicalize());
            is_same(&folder?, &path?)
        });
        compared.await.map_err(io::Error::other)?
    }

    /// Whether it is the home folder itself, which is no project.
    pub fn is_home(&self) -> bool {
        self.reach == Reach::IsHome
    }

    /// Whether nothing may be written here without a question.
    pub fn asks_first(&self) -> bool {
        self.reach != Reach::Apart
    }

    /// Whether a session of `tier` may work here.
    ///
    /// # Errors
    ///
    /// [`AppError::PermissionDenied`] — the tier writes without asking, and the
    /// home folder is this one or below it, or that is not known. The message
    /// says what to do instead; the tier is never lowered.
    pub(crate) fn admits(&self, tier: TrustTier) -> Result<(), AppError> {
        if tier != TrustTier::WriteEnabled {
            return Ok(());
        }
        let path = &self.path;
        let refused = match &self.reach {
            Reach::Apart => return Ok(()),
            Reach::IsHome => "In The Home Folder".to_owned(),
            Reach::HoldsHome => format!("In {path:?}, Which Contains The Home Folder"),
            Reach::Unknown(why) => {
                format!("In {path:?}, Which Could Not Be Compared With The Home Folder ({why})")
            }
        };
        Err(AppError::PermissionDenied(format!(
            "Write-Enabled Changes Files Without Asking, So It Is Refused {refused}. \
             Choose Another Folder, Or The Standard Or Restricted Tier."
        )))
    }
}

/// How `folder` lies to `home`.
///
/// Both are compared as canonical paths, which see through links, junctions,
/// 8.3 names, the `\\?\` form, a trailing slash and, where the file system
/// ignores it, case. One folder can still have two canonical paths (a bind mount,
/// a share of a local drive, a macOS firmlink), and the home folder can be a link
/// that stands in `folder` and leads out of it. So whether `folder` contains it is
/// not read off the two paths: it is looked for below `folder`, under each end of
/// its real path and of the one it was named by.
///
/// # Errors
///
/// Either path is relative or cannot be read, so they cannot be compared.
fn reach(folder: &Path, home: &Path) -> io::Result<Reach> {
    if !folder.is_absolute() || !home.is_absolute() {
        return Err(io::Error::new(
            ErrorKind::InvalidInput,
            "a path is relative",
        ));
    }
    let (at, real_home) = (folder.canonicalize()?, home.canonicalize()?);
    if is_same(&at, &real_home)? {
        return Ok(Reach::IsHome);
    }
    for path in [real_home.as_path(), home] {
        let names: Vec<&OsStr> = path
            .components()
            .filter_map(|part| match part {
                Component::Normal(name) => Some(name),
                _ => None,
            })
            .collect();
        let mut end = PathBuf::new();
        for name in names.into_iter().rev() {
            end = Path::new(name).join(end);
            match at.join(&end).canonicalize() {
                Ok(found) if is_same(&found, &real_home)? => return Ok(Reach::HoldsHome),
                Ok(_) => {}
                Err(error) if is_absent(&error) => {}
                Err(error) => return Err(error),
            }
        }
    }
    Ok(Reach::Apart)
}

fn is_absent(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// Whether two canonical paths lead to one folder.
fn is_same(one: &Path, other: &Path) -> io::Result<bool> {
    Ok(one == other || is_alias(one, other)?)
}

cfg_select! {
    unix => {
        fn is_alias(one: &Path, other: &Path) -> io::Result<bool> {
            use std::os::unix::fs::MetadataExt;
            let entry = |path: &Path| fs::metadata(path).map(|found| (found.dev(), found.ino()));
            Ok(entry(one)? == entry(other)?)
        }
    }
    windows => {
        /// On one drive a folder has one canonical path. Seen through a share it has
        /// another, and what stays is when it was made (std's file index is not
        /// stable). A folder that was made in the same moment counts as the same one.
        fn is_alias(one: &Path, other: &Path) -> io::Result<bool> {
            use std::os::windows::fs::MetadataExt;
            if one.components().next() == other.components().next() {
                return Ok(false);
            }
            let made = |path: &Path| fs::metadata(path).map(|found| found.creation_time());
            Ok(made(one)? == made(other)?)
        }
    }
}

#[cfg(test)]
mod tests {
    use std::assert_matches;

    use super::*;
    use crate::git::test_support::link_dir;
    use crate::test_support::temp_dir;

    fn lies(folder: &Path, home: &Path) -> Reach {
        reach(folder, home).unwrap_or_else(|error| panic!("{}: {error}", folder.display()))
    }

    #[test]
    fn test_a_folder_is_compared_by_what_it_is_and_not_by_its_name() {
        let (dir, _cleanup) = temp_dir("work-folder");
        let home = dir.join("home").join("ada");
        for made in [
            "home/ada/dev",
            "home/ada2",
            "home/ad",
            "dev/ada",
            "dev/home/ada",
        ] {
            fs::create_dir_all(dir.join(made)).unwrap();
        }
        let link = |name: &str, target: &Path| {
            let link = dir.join(name);
            link_dir(target, &link);
            link
        };
        let to_home = link("to-home", &home);
        let to_above = link("to-above", &dir.join("home"));
        let to_dev = link("to-dev", &home.join("dev"));

        assert_eq!(lies(&home, &home), Reach::IsHome);
        assert_eq!(lies(&home.join(""), &home), Reach::IsHome);
        assert_eq!(lies(&home.join("dev").join(".."), &home), Reach::IsHome);
        assert_eq!(lies(&to_home, &home), Reach::IsHome);
        assert_eq!(lies(&home, &to_home), Reach::IsHome);

        assert_eq!(lies(&dir.join("home"), &home), Reach::HoldsHome);
        assert_eq!(lies(&dir, &home), Reach::HoldsHome);
        assert_eq!(lies(&to_above, &home), Reach::HoldsHome);
        for above in home.ancestors().skip(1) {
            assert_eq!(lies(above, &home), Reach::HoldsHome, "{}", above.display());
        }

        for apart in ["home/ada/dev", "home/ada2", "home/ad", "dev", "dev/home"] {
            assert_eq!(lies(&dir.join(apart), &home), Reach::Apart, "{apart}");
        }
        assert_eq!(lies(&to_dev, &home), Reach::Apart);
    }

    /// The name of the home folder leads elsewhere, as where `/home/ada` is a link
    /// to another disk: both the folder of the link and that of the target hold it.
    #[test]
    fn test_a_home_that_is_a_link_is_held_where_the_link_is_and_where_it_leads() {
        let (dir, _cleanup) = temp_dir("work-folder");
        let real = dir.join("disk").join("u1");
        fs::create_dir_all(&real).unwrap();
        fs::create_dir(dir.join("home")).unwrap();
        let home = dir.join("home").join("ada");
        link_dir(&real, &home);
        assert_eq!(lies(&real, &home), Reach::IsHome);
        assert_eq!(lies(&dir.join("disk"), &home), Reach::HoldsHome);
        assert_eq!(lies(&dir.join("home"), &home), Reach::HoldsHome);
    }

    /// A link that leads to itself stands where the home folder would be: a read of
    /// it fails for root too, and does not say that nothing is there.
    #[test]
    fn test_a_folder_in_which_the_home_cannot_be_looked_for_is_not_compared() {
        let (dir, _cleanup) = temp_dir("work-folder");
        let home = dir.join("home").join("ada");
        let folder = dir.join("dev");
        fs::create_dir_all(&home).unwrap();
        fs::create_dir(&folder).unwrap();
        assert_eq!(lies(&folder, &home), Reach::Apart);
        link_dir(&folder.join("ada"), &folder.join("ada"));
        assert!(reach(&folder, &home).is_err());
    }

    #[test]
    fn test_what_cannot_be_read_is_not_compared() {
        let (dir, _cleanup) = temp_dir("work-folder");
        let gone = dir.join("gone");
        for (folder, home) in [
            (gone.as_path(), &*dir),
            (&*dir, gone.as_path()),
            (Path::new("src"), &*dir),
            (&*dir, Path::new("src")),
        ] {
            assert!(reach(folder, home).is_err(), "{}", folder.display());
        }
    }

    /// Lets no folder of the test have been made in the same moment.
    #[cfg(windows)]
    fn made_long_ago(folder: &Path) {
        use std::os::windows::fs::{FileTimesExt, OpenOptionsExt};
        const FILE_WRITE_ATTRIBUTES: u32 = 0x100;
        const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x0200_0000;
        let then = std::time::SystemTime::now() - std::time::Duration::from_hours(1);
        fs::OpenOptions::new()
            .access_mode(FILE_WRITE_ATTRIBUTES)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
            .open(folder)
            .and_then(|folder| folder.set_times(fs::FileTimes::new().set_created(then)))
            .unwrap();
    }

    /// `folder` through the share of its drive, which is there for an
    /// administrator only.
    #[cfg(windows)]
    fn shared(folder: &Path) -> Option<PathBuf> {
        let named = folder.display().to_string().replacen(':', "$", 1);
        let share = PathBuf::from(format!(r"\\localhost\{named}"));
        share.is_dir().then_some(share)
    }

    /// The home folder is a link, and what it leads to is seen under a second
    /// path: there it goes by its real name, and the link is nowhere.
    #[cfg(windows)]
    #[test]
    fn test_a_linked_home_is_found_through_a_share_of_where_it_leads() {
        let (dir, _cleanup) = temp_dir("work-folder");
        let real = dir.join("disk").join("u1");
        fs::create_dir_all(&real).unwrap();
        fs::create_dir(dir.join("home")).unwrap();
        let home = dir.join("home").join("ada");
        link_dir(&real, &home);
        made_long_ago(&real);
        if let Some(share) = shared(&dir.join("disk")) {
            assert_eq!(lies(&share, &home), Reach::HoldsHome);
        }
    }

    /// Case, 8.3 names, the verbatim form and a share of the same drive.
    #[cfg(windows)]
    #[test]
    fn test_windows_names_one_folder_in_many_ways() {
        let (dir, _cleanup) = temp_dir("work-folder");
        let home = dir.join("home").join("ada of the long name");
        fs::create_dir_all(&home).unwrap();
        let named = home.display().to_string();
        let names = [
            named.to_uppercase(),
            named.replace('\\', "/"),
            format!(r"\\?\{named}"),
            format!("{named}."),
        ];
        for name in names {
            assert_eq!(lies(Path::new(&name), &home), Reach::IsHome, "{name}");
        }
        if let Some(short) = crate::test_support::short_name(&home) {
            assert_eq!(lies(&short, &home), Reach::IsHome);
        }
        if let Some(share) = shared(&home) {
            made_long_ago(&home);
            assert_eq!(lies(&share, &home), Reach::IsHome);
            for above in share.ancestors().skip(1) {
                assert_eq!(lies(above, &home), Reach::HoldsHome, "{}", above.display());
            }
            let below = share.join("dev");
            fs::create_dir(&below).unwrap();
            assert_eq!(lies(&below, &home), Reach::Apart);
        }
    }

    #[tokio::test]
    async fn test_only_a_tier_that_asks_is_admitted_around_home() {
        let (dir, _cleanup) = temp_dir("work-folder");
        let home = dir.join("ada");
        let below = home.join("dev");
        fs::create_dir_all(&below).unwrap();
        let compared = async |folder: &Path| {
            WorkFolder::compared(folder.display().to_string(), Ok(home.clone())).await
        };
        for (folder, words) in [
            (compared(&home).await, "In The Home Folder."),
            (compared(&dir).await, "Which Contains The Home Folder."),
            (
                compared(&dir.join("gone")).await,
                "Which Could Not Be Compared",
            ),
        ] {
            assert!(folder.asks_first());
            for tier in [TrustTier::Standard, TrustTier::Restricted] {
                assert_matches!(folder.admits(tier), Ok(()));
            }
            let refusal = folder.admits(TrustTier::WriteEnabled).unwrap_err();
            assert_matches!(refusal, AppError::PermissionDenied(_));
            assert!(refusal.to_string().contains(words), "{refusal}");
        }
        for free in [
            compared(&below).await,
            WorkFolder::worktree(home.display().to_string()),
        ] {
            assert!(!free.asks_first() && !free.is_home());
            assert_matches!(free.admits(TrustTier::WriteEnabled), Ok(()));
        }
    }
}
