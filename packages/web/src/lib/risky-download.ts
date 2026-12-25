// Which files of a shared artifact a reader is warned about before saving them (artifacts.md §8.5): the ones that can run or unpack something.
import { artifactFileName, type ArtifactManifestFile } from './artifact'

export type RiskyFileKind = 'program' | 'installer' | 'script' | 'diskImage' | 'shortcut' | 'macroOffice' | 'archive'

const EXTENSIONS: Record<RiskyFileKind, string> = {
  program: 'exe com scr pif cpl dll sys xll jar jnlp gadget app elf run bin crx xpi',
  installer:
    'msi msp mst msix msixbundle appx appxbundle appinstaller application apk ipa deb rpm pkg mpkg flatpak snap appimage',
  script:
    'bat cmd ps1 psm1 ps1xml psc1 vb vbs vbe jse ws wsf wsc wsh hta sct chm reg msc sh bash zsh ksh csh fish command tool py pyw pyz rb pl php lua scpt scptd applescript workflow action',
  diskImage: 'iso img dmg vhd vhdx vmdk toast sparseimage',
  shortcut:
    'lnk url webloc inetloc fileloc desktop scf library-ms search-ms searchconnector-ms settingcontent-ms appref-ms theme themepack website mobileconfig',
  macroOffice: 'docm dotm xlsm xltm xlsb xlam pptm potm ppam ppsm sldm',
  archive: 'zip zipx 7z rar tar gz tgz bz2 tbz tbz2 xz txz zst lz lzh lha ace arj cab z'
}

const KIND_OF = new Map(
  (Object.entries(EXTENSIONS) as [RiskyFileKind, string][]).flatMap(([kind, list]) =>
    list.split(' ').map((extension) => [extension, kind] as const)
  )
)
// Runs when opened by itself on Windows, but is an ordinary part of a site.
const LONE_SCRIPTS = new Set(['js', 'mjs', 'cjs'])

export interface RiskyFile {
  name: string
  extension: string
  kind: RiskyFileKind
}

/** The files to warn about, in manifest order; Windows drops trailing dots and spaces, so they never hide an extension. */
export function riskyFiles(files: readonly Pick<ArtifactManifestFile, 'path'>[]): RiskyFile[] {
  return files.flatMap(({ path }) => {
    const name = artifactFileName(path)
    const bare = name.replace(/[\s.]+$/u, '')
    const dot = bare.lastIndexOf('.')
    const extension =
      dot < 0
        ? ''
        : bare
            .slice(dot + 1)
            .trim()
            .toLowerCase()
    const kind = KIND_OF.get(extension) ?? (files.length === 1 && LONE_SCRIPTS.has(extension) ? 'script' : undefined)
    return kind ? [{ name, extension, kind }] : []
  })
}
