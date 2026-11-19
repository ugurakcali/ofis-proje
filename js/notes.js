/* ===== MİMZ OFİS - GENEL OFİS NOTLARI MOTORU ===== */

        /* ===== GENEL OFİS: NOT DEFTERİ MOTORU ===== */
        // officeNotes ve currentEditingNoteId state.js dosyasında tanımlanmıştır.

        function loadOfficeNotes() {
            const saved = localStorage.getItem('mimzOfficeNotes');
            if (saved) {
                try { officeNotes = JSON.parse(saved); } catch (e) { officeNotes = []; }
            }
        }


        function renderOfficeNotes(skipPip = false) {
            const container = document.getElementById('office-notes-container');
            if (!container) return;
            container.innerHTML = '';

            let visibleNotes = officeNotes.filter(n => {
                const statusMatch = currentTab === 'active' ? !n.isArchived : n.isArchived;
                if (!statusMatch) return false;
                const f = (n.folder || '').trim();
                return currentViewFolder ? f === currentViewFolder : (f === '' || f === 'Ana Ekran');
            });
            visibleNotes.sort((a, b) => (a.isPinned !== b.isPinned ? (a.isPinned ? -1 : 1) : b.id - a.id));

            if (visibleNotes.length === 0) {
                container.innerHTML = `<div style="opacity:0.6; font-size:0.9rem; padding: 4px 2px; grid-column: 1 / -1;">${currentTab === 'archived' ? 'Bu görünümde arşivlenmiş not yok.' : 'Henüz not eklenmedi. "+ Yeni Not Ekle" ile başlayabilirsiniz.'}</div>`;
                if (!skipPip && currentPipTarget && currentPipTarget.type === 'note') renderPipContent();
                return;
            }

            const frag = document.createDocumentFragment();
            visibleNotes.forEach(note => {
                const card = document.createElement('div');
                card.className = 'note-card glitter-frame';
                card.dataset.noteId = String(note.id);
                card.draggable = true;
                card.ondragstart = (e) => handleNoteDragStart(e, note.id);
                if (note.color) card.style.backgroundColor = note.color;

                card.onclick = (e) => {
                    if (!e.target.closest('.note-card-del') && !e.target.closest('.note-card-menu-btn') && !e.target.closest('.note-card-pip-btn')) {
                        triggerSparkleBurst(e.clientX, e.clientY, 16, { burstSpeed: 4.2 });
                        openNoteEditor(note.id);
                    }
                };

                const preview = (note.content || '').trim();
                const escapedPreview = preview
                    .replace(/&/g, '&amp;')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;');

                card.innerHTML = `
                    <button class="note-card-pip-btn" onclick="openFloatingPipNote(${note.id}, event)" title="Tüm Uygulamaların Üstünde Tut (Masaüstü PiP)">
                        <svg class="icon-svg" viewBox="0 0 24 24" style="width:13px;height:13px;"><rect x="2" y="3" width="20" height="14" rx="2" ry="2"></rect><rect x="11" y="9" width="9" height="7" rx="1" ry="1" fill="currentColor"></rect></svg>
                    </button>
                    <button class="note-card-menu-btn" onclick="toggleCardMenu('note', ${note.id}, this, event)" title="Klasöre Taşı / Arşivle / Sil">
                        <svg class="icon-svg icon-sm" viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/></svg>
                    </button>
                    <button class="note-card-del" onclick="deleteOfficeNote(${note.id}, event)" title="Notu Sil">
                        <svg viewBox="0 0 24 24" width="12" height="12" stroke="currentColor" stroke-width="2.5" fill="none"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/></svg>
                    </button>
                    <div class="note-card-title">${note.isPinned ? '📌 ' : ''}${note.title || 'İsimsiz Not'}</div>
                    ${note.folder && note.folder !== 'Ana Ekran' ? `<div class="note-folder-badge" onclick="event.stopPropagation(); openFolderOrHome('${note.folder.replace(/'/g, "\\'")}')" style="cursor:pointer;" title="Bu klasörü aç">${note.folder}</div>` : ''}
                    <div class="note-card-preview">${escapedPreview ? escapedPreview : '<span style="opacity:0.5;">(Boş not)</span>'}</div>
                    <div class="note-card-date">${note.createdAt ? ('Oluşturma: ' + note.createdAt) : ''}${note.updatedAt ? (note.createdAt ? ' · Güncelleme: ' : 'Güncelleme: ') + note.updatedAt : ''}</div>
                `;
                frag.appendChild(card);
            });
            container.appendChild(frag);

            if (!skipPip && currentPipTarget && currentPipTarget.type === 'note') renderPipContent();
        }

        function createOfficeNote() {
            const note = {
                id: Date.now(),
                title: "Yeni Not",
                content: "",
                color: '#fdf6b2',
                folder: currentViewFolder || 'Ana Ekran',
                isArchived: false,
                isPinned: false,
                subNotes: [],
                createdAt: getFormattedDate(),
                updatedAt: getFormattedDate()
            };
            officeNotes.unshift(note);
            saveOfficeNotes();
            renderOfficeNotes();
            openNoteEditor(note.id);
        }

        function openNoteEditor(noteId) {
            const note = officeNotes.find(n => n.id === noteId);
            if (!note) return;
            currentEditingNoteId = noteId;
            document.getElementById('note-title-input').value = note.title || '';
            document.getElementById('note-textarea').value = note.content || '';

            const noteBox = document.getElementById('note-modal-box');
            if (note.color) {
                noteBox.style.backgroundColor = note.color;
                noteBox.style.color = getContrastColor(note.color);
            } else {
                noteBox.style.removeProperty('background-color');
                noteBox.style.removeProperty('color');
            }

            document.getElementById('note-color-picker-wrapper').classList.remove('active');
            renderNoteSubNotes();
            document.getElementById('note-modal-overlay').style.display = 'flex';
            if (typeof syncSparkleModalState === 'function') syncSparkleModalState();
            setTimeout(() => {
                const titleInp = document.getElementById('note-title-input');
                if (titleInp) titleInp.focus();
            }, 50);
        }

        /* NOT RENGİ MOTORU */
        function toggleNoteColorPicker() {
            buildNoteColorPicker();
            document.getElementById('note-color-picker-wrapper').classList.toggle('active');
        }

        let activeNoteColorDot = null;
        function buildNoteColorPicker() {
            const picker = document.getElementById('note-color-picker');
            if (!picker || picker.childElementCount > 0) return;
            const hues = [0, 15, 30, 45, 60, 75, 90, 105, 120, 135, 150, 165, 180, 195, 210, 225, 240, 255, 270, 285, 300, 315, 330, 345];
            const saturations = [45, 65];
            const lightneses = [25, 40, 60, 75, 88];
            const frag = document.createDocumentFragment();

            hues.forEach(h => {
                saturations.forEach(s => {
                    lightneses.forEach(l => {
                        const col = `hsl(${h}, ${s}%, ${l}%)`;
                        const dot = document.createElement('div');
                        dot.className = 'color-dot';
                        dot.style.backgroundColor = col;
                        dot.dataset.color = col;
                        frag.appendChild(dot);
                    });
                });
            });

            picker.appendChild(frag);
            picker.onclick = (e) => {
                const dot = e.target.closest('.color-dot');
                if (!dot || !dot.dataset.color) return;
                applyNoteColor(dot.dataset.color);
                if (activeNoteColorDot) activeNoteColorDot.classList.remove('active');
                dot.classList.add('active');
                activeNoteColorDot = dot;
            };
        }

        function applyNoteColor(color) {
            if (!currentEditingNoteId) return;
            const note = officeNotes.find(n => n.id === currentEditingNoteId);
            if (!note) return;
            note.color = color;
            note.updatedAt = getFormattedDate();
            saveOfficeNotes();

            const noteBox = document.getElementById('note-modal-box');
            if (noteBox) {
                noteBox.style.backgroundColor = color;
                noteBox.style.color = getContrastColor(color);
            }
            renderOfficeNotes();
        }

        function resetNoteColor() { applyNoteColor('#fdf6b2'); }

        /* NOT İÇİN EK NOT (ALT NOT) MOTORU */
        function renderNoteSubNotes() {
            const container = document.getElementById('note-subnotes-container');
            if (!container) return;
            container.innerHTML = '';
            const note = officeNotes.find(n => n.id === currentEditingNoteId);
            if (!note || !note.subNotes || note.subNotes.length === 0) return;

            const frag = document.createDocumentFragment();
            note.subNotes.forEach(sn => {
                const item = document.createElement('div');
                item.className = 'note-subnote-item';
                const span = document.createElement('span');
                span.textContent = sn.text;
                span.title = 'Düzenlemek için çift tıklayın';
                span.ondblclick = () => editNoteSubNote(sn.id);
                const delBtn = document.createElement('button');
                delBtn.className = 'note-subnote-del';
                delBtn.title = 'Ek Notu Sil';
                delBtn.innerHTML = `<svg viewBox="0 0 24 24" width="11" height="11" stroke="currentColor" stroke-width="2.5" fill="none"><path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/></svg>`;
                delBtn.onclick = () => deleteNoteSubNote(sn.id);
                item.appendChild(span);
                item.appendChild(delBtn);
                frag.appendChild(item);
            });
            container.appendChild(frag);
        }

        function addNoteSubNote() {
            if (!currentEditingNoteId) return;
            const input = document.getElementById('note-subnote-input');
            const text = (input.value || '').trim();
            if (!text) return;
            const note = officeNotes.find(n => n.id === currentEditingNoteId);
            if (!note) return;
            if (!note.subNotes) note.subNotes = [];
            note.subNotes.push({ id: Date.now(), text: text });
            note.updatedAt = getFormattedDate();
            saveOfficeNotes();
            input.value = '';
            renderNoteSubNotes();
        }

        function editNoteSubNote(subNoteId) {
            const note = officeNotes.find(n => n.id === currentEditingNoteId);
            if (!note || !note.subNotes) return;
            const sn = note.subNotes.find(s => s.id === subNoteId);
            if (!sn) return;
            const updated = prompt('Ek Notu Düzenle:', sn.text);
            if (updated === null) return;
            const trimmed = updated.trim();
            if (!trimmed) return;
            sn.text = trimmed;
            note.updatedAt = getFormattedDate();
            saveOfficeNotes();
            renderNoteSubNotes();
        }

        function deleteNoteSubNote(subNoteId) {
            const note = officeNotes.find(n => n.id === currentEditingNoteId);
            if (!note || !note.subNotes) return;
            note.subNotes = note.subNotes.filter(s => s.id !== subNoteId);
            note.updatedAt = getFormattedDate();
            saveOfficeNotes();
            renderNoteSubNotes();
        }

        function closeNoteModalOverlay(event) {
            if (event.target === document.getElementById('note-modal-overlay')) saveAndCloseNoteModal();
        }

        function saveAndCloseNoteModal() {
            if (currentEditingNoteId) {
                const note = officeNotes.find(n => n.id === currentEditingNoteId);
                if (note) {
                    const newTitle = document.getElementById('note-title-input').value.trim() || 'İsimsiz Not';
                    const newContent = document.getElementById('note-textarea').value;
                    if (note.title !== newTitle || note.content !== newContent) {
                        note.title = newTitle;
                        note.content = newContent;
                        note.updatedAt = getFormattedDate();
                        saveOfficeNotes();
                    }
                }
            }
            if (typeof flushPendingLocalSaves === 'function') flushPendingLocalSaves(false);
            document.getElementById('note-modal-overlay').style.display = 'none';
            currentEditingNoteId = null;
            if (typeof syncSparkleModalState === 'function') syncSparkleModalState();
            renderOfficeNotes();
        }

        function deleteOfficeNote(noteId, event) {
            if (event) event.stopPropagation();
            if (!confirm('Bu notu silmek istediğinizden emin misiniz?')) return;
            officeNotes = officeNotes.filter(n => n.id !== noteId);
            saveOfficeNotes();
            renderOfficeNotes();
            showToast('Not silindi.', 'delete');
        }

        /* ==========================================================================
           GOOGLE KEEP STİLİ: NOT <-> TO-DO ÇİFT YÖNLÜ DÖNÜŞTÜRME MOTORU
           ========================================================================== */

        function splitParagraphSentences(text) {
            const trimmed = (text || '').trim();
            if (!trimmed) return [];
            const rawParts = trimmed.split(/(?<=[.!?])\s+/);
            const merged = [];
            for (let i = 0; i < rawParts.length; i++) {
                const part = rawParts[i].trim();
                if (!part) continue;
                // "1. Madde" gibi madde numaralarını yanlışlıkla cümle sonu sayma
                if (/^\d{1,3}\.$/.test(part) && i + 1 < rawParts.length) {
                    rawParts[i + 1] = part + ' ' + rawParts[i + 1];
                    continue;
                }
                merged.push(part);
            }
            return merged;
        }

        function cleanKeepChecklistLine(rawLine) {
            if (rawLine === null || rawLine === undefined) return { text: '', completed: false };
            const rawStr = String(rawLine);
            const hasStrikethrough = rawStr.includes('\u0336');
            let s = rawStr.replace(/\u0336/g, '').trim();
            let wasChecked = false;

            if (/^\[[xX✓✔]\]\s*/.test(s)) {
                wasChecked = true;
                s = s.replace(/^\[[xX✓✔]\]\s*/, '').trim();
            } else if (/^\[\s?\]\s*/.test(s)) {
                s = s.replace(/^\[\s?\]\s*/, '').trim();
            } else if (/^[✓✔☑]\s+/.test(s)) {
                wasChecked = true;
                s = s.replace(/^[✓✔☑]\s+/, '').trim();
            } else if (/^[☐]\s+/.test(s)) {
                s = s.replace(/^[☐]\s+/, '').trim();
            }

            // Varsa baştaki "-", "*", "•", "1." gibi liste işaretlerini temizle (16.11.26 gibi tarihleri koru)
            let prev = '';
            while (s && s !== prev) {
                prev = s;
                s = s
                    .replace(/^[-*•◦▪‣–—]+\s+/, '')
                    .replace(/^[•◦▪‣]+\s*/, '')
                    .replace(/^[-*]\s*(?=[^\d-])/, '')
                    .replace(/^\d{1,4}[.)]\s+/, '')
                    .trim();
            }

            return { text: s, completed: wasChecked || hasStrikethrough };
        }

        function toUnicodeStrikethrough(text) {
            return String(text || '')
                .split('')
                .map(ch => (ch === '\n' || ch === '\r') ? ch : (ch + '\u0336'))
                .join('');
        }

        function syncEditingNoteIfOpen(noteId) {
            if (currentEditingNoteId !== noteId) return;
            const note = officeNotes.find(n => n.id === noteId);
            if (!note) return;
            const titleEl = document.getElementById('note-title-input');
            const contentEl = document.getElementById('note-textarea');
            if (!titleEl || !contentEl) return;
            const newTitle = titleEl.value.trim() || 'İsimsiz Not';
            const newContent = contentEl.value;
            if (note.title !== newTitle || note.content !== newContent) {
                note.title = newTitle;
                note.content = newContent;
                note.updatedAt = getFormattedDate();
                saveOfficeNotes();
                renderOfficeNotes();
            }
        }

        async function convertNoteToTodo(noteId) {
            const note = officeNotes.find(n => n.id === noteId);
            if (!note) return;

            syncEditingNoteIfOpen(noteId);

            const rawText = (note.content || '').trim();
            const rawLines = rawText
                ? rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
                : [];
            const subNoteLines = (note.subNotes || [])
                .map(sn => (sn && sn.text ? sn.text.trim() : ''))
                .filter(Boolean);

            if (rawLines.length === 0 && subNoteLines.length === 0) {
                showToast('Çevrilecek içerik yok.', 'warning');
                return;
            }

            let candidateLines = [...rawLines];

            // Not tek bir paragraf halindeyse (hiç Enter yoksa) cümlelere bölme seçeneği sun
            if (rawLines.length === 1) {
                const sentences = splitParagraphSentences(rawLines[0]);
                if (sentences.length >= 2) {
                    const choice = await openKeepChoiceDialog({
                        title: 'Tek Paragraf Algılandı',
                        message: 'Bu notta satır ayrımı bulunmuyor. Cümlelere göre bölünsün mü?',
                        buttons: [
                            { label: `Evet, Cümlelere Böl (${sentences.length} madde)`, value: 'split', variant: 'primary' },
                            { label: 'Hayır, Tek Madde Olsun', value: 'single' },
                            { label: 'İptal', value: 'cancel', variant: 'cancel' }
                        ]
                    });
                    if (!choice || choice === 'cancel') return;
                    if (choice === 'split') {
                        candidateLines = sentences;
                    }
                }
            }

            const allCandidates = [...candidateLines, ...subNoteLines];
            const seenTexts = new Set();
            const cleanedItems = [];

            allCandidates.forEach(line => {
                const parsed = cleanKeepChecklistLine(line);
                if (!parsed.text) return;
                if (seenTexts.has(parsed.text)) return;
                seenTexts.add(parsed.text);
                cleanedItems.push(parsed);
            });

            if (cleanedItems.length === 0) {
                showToast('Çevrilecek içerik yok.', 'warning');
                return;
            }

            const rawTitle = (note.title || '').trim();
            const hasMeaningfulTitle = rawTitle && rawTitle !== 'İsimsiz Not' && rawTitle !== 'Yeni Not';
            let listTitle = 'Notlardan çevrildi';
            if (hasMeaningfulTitle) {
                listTitle = rawTitle;
            } else if (cleanedItems[0] && cleanedItems[0].text) {
                const first = cleanedItems[0].text;
                listTitle = first.length > 60 ? (first.slice(0, 57) + '...') : first;
            }

            const baseId = Date.now();
            const newProj = {
                id: baseId,
                title: listTitle,
                folder: (note.folder || '').trim() || 'Ana Ekran',
                color: note.color || '#f2c14e',
                isArchived: false,
                isPinned: false,
                isRuhsat: false,
                category: 'ofis',
                createdAt: getFormattedDate(),
                updatedAt: getFormattedDate(),
                tasks: cleanedItems.map((item, idx) => ({
                    id: baseId + idx + 1,
                    text: item.text,
                    completed: Boolean(item.completed),
                    subtasks: []
                }))
            };

            if (typeof recordState === 'function') recordState();
            // Orijinal not silinmez; yeni to-do listesi olarak kopyalanır
            projects.unshift(newProj);
            saveProjects();
            refreshAllViews();
            if (typeof renderOfficeNotes === 'function') renderOfficeNotes();

            showToast(`${newProj.tasks.length} madde to-do'ya eklendi.`, 'info', {
                actionLabel: "To-Do'ya Git →",
                onAction: () => navigateToConvertedTodo(newProj.id, newProj.folder)
            });
        }

        function convertActiveNoteToTodo() {
            if (!currentEditingNoteId) return;
            convertNoteToTodo(currentEditingNoteId);
        }

        function navigateToConvertedTodo(projectId, folderName) {
            const noteOverlay = document.getElementById('note-modal-overlay');
            if (noteOverlay && noteOverlay.style.display === 'flex') {
                saveAndCloseNoteModal();
            }
            if (typeof switchFilterTab === 'function') switchFilterTab('active');
            if (typeof switchAppMode === 'function') switchAppMode('ofis');
            const targetFolder = (folderName || '').trim();
            if (targetFolder && targetFolder !== 'Ana Ekran') {
                if (typeof openFolder === 'function') openFolder(targetFolder);
            } else if (typeof goHome === 'function') {
                goHome();
            }
            setTimeout(() => {
                const card = document.querySelector(`[data-project-id="${projectId}"]`);
                if (card) {
                    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    card.classList.add('keep-converted-highlight');
                    setTimeout(() => card.classList.remove('keep-converted-highlight'), 3000);
                } else {
                    const container = document.getElementById('projects-container');
                    if (container) container.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            }, 80);
        }

        async function convertTodoToNote(projectId) {
            const proj = projects.find(p => p.id === projectId);
            if (!proj) return;

            // Açık proje modalındaki düzenlemeleri önce senkronize et
            if (typeof currentEditingProjectId !== 'undefined' && currentEditingProjectId === projectId) {
                const mOverlay = document.getElementById('modal-overlay');
                if (mOverlay && mOverlay.style.display === 'flex') {
                    const mTitle = document.getElementById('modal-title');
                    const mFolder = document.getElementById('modal-folder');
                    if (mTitle && mTitle.value.trim()) proj.title = mTitle.value.trim();
                    if (mFolder) proj.folder = mFolder.value.trim() || 'Ana Ekran';
                    saveProjects();
                }
            }

            const rawEntries = [];
            (proj.tasks || []).forEach(t => {
                const taskText = (t.text || '').trim();
                const subs = Array.isArray(t.subtasks) ? t.subtasks : [];
                if (proj.isRuhsat && subs.length > 0) {
                    if (taskText) rawEntries.push({ text: taskText, completed: false, isSectionHeader: true });
                    subs.forEach(st => {
                        const stText = (st.text || st.desc || '').trim();
                        if (stText) rawEntries.push({ text: stText, completed: Boolean(st.completed) });
                    });
                } else {
                    if (taskText) rawEntries.push({ text: taskText, completed: Boolean(t.completed) });
                    subs.forEach(st => {
                        const stText = (st.text || st.desc || '').trim();
                        if (stText) rawEntries.push({ text: stText, completed: Boolean(st.completed), isSubtask: true });
                    });
                }
            });

            const checkableEntries = rawEntries.filter(e => !e.isSectionHeader);
            if (checkableEntries.length === 0) {
                showToast('Çevrilecek içerik yok.', 'warning');
                return;
            }

            const completedCount = checkableEntries.filter(e => e.completed).length;
            let completedMode = 'normal';

            if (completedCount > 0) {
                const choice = await openKeepChoiceDialog({
                    title: 'Tamamlanan Maddeler Nasıl Aktarılsın?',
                    message: `Listede ${completedCount} adet tamamlanmış madde var. Düz yazılı nota nasıl çevrilsin?`,
                    buttons: [
                        { label: 'Tamamlananları Atla (Sadece Kalanlar)', value: 'skip', variant: 'primary' },
                        { label: 'Üstü Çizili Olarak Gelsin', value: 'strike' },
                        { label: 'Normal Yazı Olarak Ekle', value: 'normal' },
                        { label: 'İptal', value: 'cancel', variant: 'cancel' }
                    ]
                });
                if (!choice || choice === 'cancel') return;
                completedMode = choice;
            }

            const noteLines = [];
            const seen = new Set();
            let itemCount = 0;

            rawEntries.forEach(entry => {
                if (entry.isSectionHeader) {
                    if (noteLines.length > 0) noteLines.push('');
                    noteLines.push(entry.text);
                    return;
                }
                if (entry.completed && completedMode === 'skip') return;

                const cleanText = entry.text.trim();
                if (!cleanText || seen.has(cleanText)) return;
                seen.add(cleanText);

                let finalLine = cleanText;
                if (entry.completed && completedMode === 'strike') {
                    finalLine = toUnicodeStrikethrough(cleanText);
                }
                if (entry.isSubtask) {
                    finalLine = '  ' + finalLine;
                }
                noteLines.push(finalLine);
                itemCount++;
            });

            if (itemCount === 0) {
                showToast('Tamamlananlar atlandığı için aktarılacak madde kalmadı.', 'warning');
                return;
            }

            const newNote = {
                id: Date.now(),
                title: (proj.title || '').trim() || 'To-Do Listesinden Not',
                content: noteLines.join('\n'),
                color: proj.color || '#fdf6b2',
                folder: (proj.folder || '').trim() || 'Ana Ekran',
                isArchived: false,
                isPinned: false,
                subNotes: [],
                createdAt: getFormattedDate(),
                updatedAt: getFormattedDate()
            };

            officeNotes.unshift(newNote);
            saveOfficeNotes();
            renderOfficeNotes();
            if (typeof renderProjects === 'function') renderProjects();

            showToast(`${itemCount} madde nota çevrildi.`, 'info', {
                actionLabel: 'Notlara Git →',
                onAction: () => navigateToConvertedNote(newNote.id, newNote.folder)
            });
        }

        function navigateToConvertedNote(noteId, folderName) {
            const projOverlay = document.getElementById('modal-overlay');
            if (projOverlay && projOverlay.style.display === 'flex' && typeof saveAndCloseModal === 'function') {
                saveAndCloseModal();
            }
            if (typeof switchFilterTab === 'function') switchFilterTab('active');
            if (typeof switchAppMode === 'function') switchAppMode('ofis');
            const targetFolder = (folderName || '').trim();
            if (targetFolder && targetFolder !== 'Ana Ekran') {
                if (typeof openFolder === 'function') openFolder(targetFolder);
            } else if (typeof goHome === 'function') {
                goHome();
            }
            setTimeout(() => {
                const card = document.querySelector(`[data-note-id="${noteId}"]`);
                if (card) {
                    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    card.classList.add('keep-converted-highlight');
                    setTimeout(() => card.classList.remove('keep-converted-highlight'), 3000);
                } else {
                    const sec = document.getElementById('office-notes-container');
                    if (sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }
            }, 80);
        }
