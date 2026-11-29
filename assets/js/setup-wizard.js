(function(){
  const steps=[...document.querySelectorAll('.wizard-step')];
  const bar=document.getElementById('progress-bar');
  const indicator=document.getElementById('step-indicator');
  const back=document.getElementById('back-step');
  const next=document.getElementById('next-step');
  let current=0;
  function render(){
    steps.forEach((step,index)=>step.classList.toggle('active',index===current));
    bar.style.width=((current+1)/steps.length*100)+'%';
    indicator.textContent='Step '+(current+1)+' of '+steps.length;
    back.disabled=current===0;
    next.textContent=current===steps.length-1?'Finish':'Continue';
  }
  back.addEventListener('click',()=>{if(current>0){current--;render();window.scrollTo({top:0,behavior:'smooth'});}});
  next.addEventListener('click',()=>{
    if(current===steps.length-1){
      if(!document.getElementById('finished-check').checked){
        alert('Please confirm that you have added the three GitHub Actions Secrets.');
        return;
      }
      const owner=document.getElementById('repo-owner').value.trim();
      if(owner){
        window.open('https://github.com/'+encodeURIComponent(owner)+'/asset-register-extractor/actions/workflows/setup-cloudflare.yml','_blank','noopener');
      } else {
        alert('Open your Fork and select Actions → MECHASSET - Automatic Cloudflare Setup.');
      }
      return;
    }
    current++;render();window.scrollTo({top:0,behavior:'smooth'});
  });
  document.querySelectorAll('.copy-secret').forEach(button=>{
    button.addEventListener('click',async()=>{
      const value=button.dataset.copy;
      try{await navigator.clipboard.writeText(value);button.textContent='Copied';}
      catch{alert('Copy this secret name: '+value);}
      setTimeout(()=>button.textContent='Copy name',1400);
    });
  });
  const owner=document.getElementById('repo-owner');
  const secretsLink=document.getElementById('open-secrets');
  const workflowLink=document.getElementById('open-workflow');
  function updateLinks(){
    const name=owner.value.trim();
    if(/^[a-zA-Z0-9-]+$/.test(name)){
      secretsLink.href='https://github.com/'+name+'/asset-register-extractor/settings/secrets/actions';
      workflowLink.href='https://github.com/'+name+'/asset-register-extractor/actions';
    }else{
      secretsLink.href='https://github.com/settings';
      workflowLink.href='https://github.com/hendriseptian/asset-register-extractor/actions';
    }
  }
  owner.addEventListener('input',updateLinks);
  render();
})();